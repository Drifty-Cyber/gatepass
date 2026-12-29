import "server-only";
import { expireReservations } from "@/server/checkout/release";
import { db, T } from "@/server/db/client";
import { sql } from "@/server/db/sql";
import { buryCrashedJobs, runDueJobsTogether } from "@/server/jobs/queue";
import { flagFailedRefunds, reconcileRefunds, requeueStuckRefunds } from "@/server/payments/refunds";
import { reconcilePayments } from "@/server/payments/verify";

/** True for one caller per interval, however many cron calls overlap. */
async function due(name: string, everySeconds: number): Promise<boolean> {
  return (
    (await db.run(sql`
      INSERT INTO ${T.task_runs} AS t (name, started_at) VALUES (${name}, now())
      ON CONFLICT (name) DO UPDATE SET started_at = now() WHERE t.started_at <= now() - make_interval(secs => ${everySeconds})`)) === 1
  );
}

/**
 * The safety net, called every 30 minutes or so. Nothing a buyer waits for
 * depends on it: lapsed holds are ignored or freed on demand, and emails,
 * webhooks and refunds start right after the request that caused them. Safe to
 * call more often, twice at once, or late: every step claims its work in the
 * database first. One step failing does not stop the others.
 */
export async function tick(): Promise<Record<string, unknown>> {
  const report: Record<string, unknown> = {};
  const step = async (name: string, fn: () => Promise<unknown>) => {
    try {
      report[name] = await fn();
    } catch (error) {
      console.error(`Scheduled step ${name} failed:`, error);
      report[name] = "failed";
    }
  };

  // Together the budgets stay far below the route's maxDuration.
  await step("expired", () => expireReservations({ budgetMs: 10_000 }));
  // Slightly under five minutes, so a call that is a little early still counts.
  if (await due("reconcile", 290)) {
    await step("reconciled", () => reconcilePayments({ budgetMs: 30_000 }));
    await step("refunds", async () => {
      await requeueStuckRefunds();
      return { settled: await reconcileRefunds(), flagged: await flagFailedRefunds() };
    });
  }
  await step("dead", buryCrashedJobs);
  await step("jobs", () => runDueJobsTogether({ budgetMs: 90_000 }));
  if (await due("prune", 86_000)) await step("pruned", prune);
  return report;
}

async function prune(): Promise<void> {
  await db.run(sql`DELETE FROM ${T.rate_limits} WHERE expires_at < now()`);
  await db.run(sql`DELETE FROM ${T.auth_tokens} WHERE expires_at < now() - interval '1 day'`);
  await db.run(sql`DELETE FROM ${T.email_verification_codes} WHERE expires_at < now() - interval '1 day'`);
}
