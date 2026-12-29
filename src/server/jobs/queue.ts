import "server-only";
import { after } from "next/server";
import { db, type Db, T } from "@/server/db/client";
import { sql } from "@/server/db/sql";

export type JobType = "mail.code" | "mail.invitation" | "mail.tickets" | "webhook.paystack" | "refund.submit" | "event.cancelled" | "mail.event_cancelled";

/**
 * Seconds to wait before each retry. One more try than there are waits. The
 * first two are short enough for the function that queued the job to do them
 * itself; the rest wait for the tick, however long after they are due that is. The long
 * ones end five minutes before a tick, or they would just miss it and wait for
 * another.
 */
const BACKOFF: Record<JobType, number[]> = {
  "mail.code": [10, 60, 300],
  "mail.invitation": [10, 60, 600, 1500],
  "mail.tickets": [10, 60, 600, 1500],
  "webhook.paystack": [10, 60, 300, 900],
  "refund.submit": [10, 60, 600, 1500, 3300],
  "event.cancelled": [10, 60, 600, 1500, 3300],
  "mail.event_cancelled": [10, 60, 600, 1500, 3300],
};
/**
 * A cancelled event can queue thousands of these at once. They run after
 * everything else, so no other buyer waits behind them for a ticket.
 */
const BULK: JobType[] = ["refund.submit", "mail.event_cancelled"];
/** Below the default pool size, so requests still get a connection. */
const RUNNERS = 3;
/** Longer than any job can take (Paystack calls stop after 15 seconds). */
const LEASE_SECONDS = 120;
/** More than any type's own tries: only a job that kills its runner gets here. */
const MAX_CLAIMS = 8;

/**
 * Records work to do, in the caller's transaction: if the change commits the
 * job exists, and if it rolls back the job never did. `uniqueKey` keeps at
 * most one waiting job for the same thing.
 */
export async function enqueue(on: Db, type: JobType, payload: Record<string, unknown>, uniqueKey: string | null = null): Promise<void> {
  await on.run(sql`
    INSERT INTO ${T.jobs} (type, payload, unique_key) VALUES (${type}, ${JSON.stringify(payload)}::jsonb, ${uniqueKey})
    ON CONFLICT (unique_key) WHERE status = 'queued' AND unique_key IS NOT NULL DO NOTHING`);
}

/** The same for many jobs in one statement. */
export async function enqueueAll(on: Db, type: JobType, jobs: { payload: Record<string, unknown>; uniqueKey: string }[]): Promise<void> {
  if (jobs.length === 0) return;
  await on.run(sql`
    INSERT INTO ${T.jobs} (type, payload, unique_key)
    SELECT ${type}, job->'payload', job->>'uniqueKey' FROM jsonb_array_elements(${JSON.stringify(jobs)}::jsonb) AS job
    ON CONFLICT (unique_key) WHERE status = 'queued' AND unique_key IS NOT NULL DO NOTHING`);
}

type JobRow = { id: number; type: JobType; payload: Record<string, unknown>; attempts: number };

/**
 * Takes due jobs one at a time until none is left or time runs out.
 *
 * SKIP LOCKED plus a lease means two runners never hold the same job. If a
 * runner dies, the lease ends and another picks the job up, so every handler
 * must be safe to run twice.
 */
export async function runDueJobs(options: { budgetMs?: number; max?: number } = {}): Promise<{ done: number; failed: number }> {
  const { handlers } = await import("@/server/jobs/handlers");
  const deadline = Date.now() + (options.budgetMs ?? 20_000);
  const max = options.max ?? 200;
  let done = 0;
  let failed = 0;

  while (done + failed < max && Date.now() < deadline) {
    const job = await db.row<JobRow>(sql`
      UPDATE ${T.jobs} SET attempts = attempts + 1, locked_until = now() + make_interval(secs => ${LEASE_SECONDS})
      WHERE id = (
        SELECT id FROM ${T.jobs}
        WHERE status = 'queued' AND run_at <= now() AND attempts < ${MAX_CLAIMS} AND (locked_until IS NULL OR locked_until < now())
        ORDER BY type = ANY(${BULK}::text[]), run_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      RETURNING id, type, payload, attempts`);
    if (!job) break;

    try {
      await handlers[job.type](job.payload);
      // `attempts` proves this runner still owns the job.
      await db.run(sql`DELETE FROM ${T.jobs} WHERE id = ${job.id} AND attempts = ${job.attempts}`);
      done++;
    } catch (error) {
      failed++;
      await recordFailure(job, error);
    }
  }
  return { done, failed };
}

/** Several runners side by side, for a long queue. Each job still goes to one of them. */
export async function runDueJobsTogether(options: { budgetMs?: number; max?: number } = {}): Promise<{ done: number; failed: number }> {
  const results = await Promise.all(Array.from({ length: RUNNERS }, () => runDueJobs(options)));
  return { done: results.reduce((sum, r) => sum + r.done, 0), failed: results.reduce((sum, r) => sum + r.failed, 0) };
}

/** A job that ends its runner every time never reaches recordFailure. */
export async function buryCrashedJobs(): Promise<number> {
  const buried = await db.rows<{ id: number; type: string }>(sql`
    UPDATE ${T.jobs} SET status = 'dead', locked_until = NULL, last_error = coalesce(last_error, 'The runner died every time.')
    WHERE status = 'queued' AND attempts >= ${MAX_CLAIMS} AND (locked_until IS NULL OR locked_until < now()) RETURNING id, type`);
  for (const job of buried) console.error("Job kept killing its runner; needs a person.", job);
  return buried.length;
}

async function recordFailure(job: JobRow, error: unknown): Promise<void> {
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
  const wait = BACKOFF[job.type]?.[job.attempts - 1];
  const dead = wait === undefined;
  await db.run(sql`
    UPDATE ${T.jobs} SET
      status = ${dead ? "dead" : "queued"}, locked_until = NULL, last_error = ${message},
      run_at = now() + make_interval(secs => ${wait ?? 0})
    WHERE id = ${job.id} AND attempts = ${job.attempts}`);
  if (dead) console.error(`Job gave up after ${job.attempts} tries; needs a person.`, { id: job.id, type: job.type, error: message });
  else console.warn("Job failed and will be retried.", { id: job.id, type: job.type, attempt: job.attempts, error: message });
}

/**
 * Runs work once the response has been sent. It is only a head start: whatever
 * it does not finish is still in the jobs table for the next cron call.
 */
export function afterResponse(fn: () => Promise<unknown>): void {
  try {
    after(() => fn().catch((error) => console.error("Work after the response failed:", error)));
  } catch {
    // Not inside a request (scripts and tests): cron or the caller does it.
  }
}

/** Covers the two quick retries of every job type. */
const LONGEST_WAIT_SECONDS = 65;
const QUICK_RETRIES = 2;

/**
 * Runs due jobs and stays for the quick retries of any that fail, because
 * someone is waiting for that email and the tick may be many minutes away.
 */
export async function runJobsAndRetry(sleep = (ms: number) => new Promise<unknown>((resolve) => setTimeout(resolve, ms))): Promise<void> {
  for (let retry = 0; ; retry++) {
    const { failed } = await runDueJobs({ budgetMs: 20_000, max: 20 });
    if (failed === 0 || retry === QUICK_RETRIES) return;
    const next = await db.row<{ wait: number }>(sql`
      SELECT greatest(0, extract(epoch FROM min(run_at) - now()))::float8 AS wait FROM ${T.jobs}
      WHERE status = 'queued' AND attempts > 0 AND locked_until IS NULL`);
    if (next?.wait == null || next.wait > LONGEST_WAIT_SECONDS) return;
    await sleep(Math.ceil(next.wait * 1000) + 50);
  }
}

export const runJobsAfterResponse = (): void => afterResponse(() => runJobsAndRetry());
