import { afterEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/api/cron/tick/route";
import { ORDER_TOKEN_CONTEXT } from "@/server/checkout/reserve";
import { encrypt } from "@/server/crypto";
import { db, T, transaction } from "@/server/db/client";
import { sql } from "@/server/db/sql";
import { JOB_SECRET } from "@/server/jobs/handlers";
import { buryCrashedJobs, enqueue, runDueJobs } from "@/server/jobs/queue";
import { tick } from "@/server/jobs/tick";
import type { Mail } from "@/server/mail/send";
import { confirmFreeOrder } from "@/server/payments/confirm";
import { countRows, fresh, hours, jobsOf, makeEvent, makeUser } from "./support/factories";
import { heldOrder, lapse, tokenOf, fakePaystack } from "./support/paystack";

const outbox = vi.hoisted(() => ({ mails: [] as Mail[], broken: false }));
vi.mock("@/server/mail/send", () => ({
  sendMail: async (mail: Mail) => {
    if (outbox.broken) throw new Error("smtp down");
    outbox.mails.push(mail);
  },
}));
vi.mock("next/server", async (actual) => ({ ...(await actual<object>()), connection: async () => {} }));

fakePaystack();
afterEach(() => {
  outbox.mails.length = 0;
  outbox.broken = false;
  vi.restoreAllMocks();
});
const quiet = () => (["warn", "error"] as const).forEach((level) => vi.spyOn(console, level).mockImplementation(() => {}));
const jobs = () =>
  db.rows<{ id: number; status: string; attempts: number; run_at: Date; locked_until: Date | null; last_error: string | null }>(sql`SELECT * FROM ${T.jobs} ORDER BY id`);
const codeJob = async (code = "123456", values = {}) => {
  const user = await makeUser({ email_verified_at: null, ...values });
  const row = await db.row<{ id: number }>(sql`
    INSERT INTO ${T.email_verification_codes} (user_id, code_hash, expires_at) VALUES (${user.id}, 'x', now() + interval '15 minutes') RETURNING id`);
  await enqueue(db, "mail.code", { user_id: user.id, code_id: row!.id, secret: encrypt(code, JOB_SECRET) }, `code:${user.id}`);
  return user;
};
const makeDue = () => db.run(sql`UPDATE ${T.jobs} SET run_at = now()`);

describe("the job queue", () => {
  it("runs a due job once and deletes it", async () => {
    const user = await codeJob();
    expect(await runDueJobs()).toEqual({ done: 1, failed: 0 });
    expect(await runDueJobs()).toEqual({ done: 0, failed: 0 });
    expect(outbox.mails).toMatchObject([{ to: user.email }]);
    expect(outbox.mails[0].text).toContain("123456");
    expect(await countRows("jobs")).toBe(0);
  });

  it("retries with growing waits and then gives up", async () => {
    quiet();
    outbox.broken = true;
    await codeJob();
    for (const wait of [10, 60, 300]) {
      await makeDue();
      expect(await runDueJobs()).toEqual({ done: 0, failed: 1 });
      const [job] = await jobs();
      expect(job).toMatchObject({ status: "queued", locked_until: null, last_error: "smtp down" });
      expect(Math.abs((job.run_at.getTime() - Date.now()) / 1000 - wait)).toBeLessThan(5);
      expect(await runDueJobs()).toEqual({ done: 0, failed: 0 });
    }
    await makeDue();
    await runDueJobs();
    expect((await jobs())[0]).toMatchObject({ status: "dead", attempts: 4 });
    await makeDue();
    expect(await runDueJobs()).toEqual({ done: 0, failed: 0 });
  });

  it("leaves a job alone while another runner holds its lease", async () => {
    await codeJob();
    await db.run(sql`UPDATE ${T.jobs} SET locked_until = now() + interval '1 minute'`);
    expect(await runDueJobs()).toEqual({ done: 0, failed: 0 });
  });

  it("keeps one waiting job per unique key", async () => {
    await enqueue(db, "refund.submit", { refund_id: 1 }, "refund:1");
    await enqueue(db, "refund.submit", { refund_id: 1 }, "refund:1");
    await enqueue(db, "refund.submit", { refund_id: 1 });
    expect(await countRows("jobs")).toBe(2);
  });

  it("forgets a job whose transaction rolled back", async () => {
    await expect(
      transaction(async (tx) => {
        await enqueue(tx, "mail.tickets", { order_id: "x" });
        throw new Error("abort");
      }),
    ).rejects.toThrow("abort");
    expect(await countRows("jobs")).toBe(0);
  });

  it("never stores codes or order tokens in the clear", async () => {
    const { order } = await heldOrder({ price: 0 });
    await confirmFreeOrder(order.id);
    await codeJob("987654");
    const stored = JSON.stringify(await db.rows(sql`SELECT payload FROM ${T.jobs}`));
    expect(stored).not.toContain("987654");
    expect(stored).not.toContain(tokenOf(order));
    expect(tokenOf(order)).toHaveLength(64);
    expect(order.access_token).not.toBe(encrypt(tokenOf(order), ORDER_TOKEN_CONTEXT));
  });

  it("sends no mail that no longer applies", async () => {
    await codeJob("111111", { email_verified_at: new Date() });
    const event = await makeEvent();
    const inviter = await makeUser();
    const invitation = (await db.row<{ id: number }>(sql`
      INSERT INTO ${T.staff_invitations} (event_id, email, role, token_hash, invited_by, expires_at, revoked_at)
      VALUES (${event.id}, 'x@example.com', 'scanner', ${"a".repeat(64)}, ${inviter.id}, ${hours(1)}, now()) RETURNING id`))!;
    await enqueue(db, "mail.invitation", { invitation_id: invitation.id, secret: encrypt("tok", JOB_SECRET) });
    const { order } = await heldOrder();
    await enqueue(db, "mail.tickets", { order_id: order.id });
    await codeJob("222222");
    await db.run(sql`UPDATE ${T.email_verification_codes} SET expires_at = now() - interval '1 second'`);
    expect(await runDueJobs()).toEqual({ done: 4, failed: 0 });
    expect(outbox.mails).toHaveLength(0);
  });

  it("keeps the ticket email queued when mail is down, with tickets already issued", async () => {
    quiet();
    outbox.broken = true;
    const { order } = await heldOrder({ price: 0 });
    await confirmFreeOrder(order.id);
    await runDueJobs();
    expect(await jobsOf("mail.tickets")).toMatchObject([{ status: "queued", attempts: 1 }]);
    expect(await countRows("tickets")).toBe(2);
  });
});

describe("the scheduled tick", () => {
  it("expires holds, runs jobs and reconciles at most once per interval", async () => {
    const { order, type } = await heldOrder();
    await lapse(order.id);
    await codeJob();
    const first = await tick();
    expect(first).toMatchObject({ expired: 1, reconciled: { checked: 0, failures: 0 }, jobs: { done: 1, failed: 0 } });
    expect((await fresh<{ reserved: number }>("ticket_types", type.id)).reserved).toBe(0);
    const second = await tick();
    expect(second).not.toHaveProperty("reconciled");
    expect(second).not.toHaveProperty("pruned");
  });

  it("runs the periodic steps once when two calls overlap", async () => {
    const reports = await Promise.all([tick(), tick(), tick()]);
    expect(reports.filter((r) => "reconciled" in r)).toHaveLength(1);
  });

  it("carries on past a hold that cannot be released", async () => {
    quiet();
    const broken = await heldOrder();
    const fine = await heldOrder();
    await db.run(sql`UPDATE ${T.orders} SET expires_at = now() - interval '1 hour' WHERE id = ${broken.order.id}`);
    await lapse(fine.order.id);
    // Releasing would take reserved below zero, which the database refuses.
    await db.run(sql`UPDATE ${T.ticket_types} SET reserved = 0 WHERE id = ${broken.type.id}`);
    await codeJob();
    expect(await tick()).toMatchObject({ expired: 1, jobs: { done: 1, failed: 0 } });
  });

  it("prunes only what has expired", async () => {
    await db.run(sql`INSERT INTO ${T.rate_limits} (key, hits, expires_at) VALUES (${"a".repeat(64)}, 1, now() - interval '1 second'), (${"b".repeat(64)}, 1, now() + interval '1 hour')`);
    await tick();
    expect(await countRows("rate_limits")).toBe(1);
  });
});

describe("the cron endpoint", () => {
  const call = (handler: typeof GET, authorization?: string) =>
    handler(new Request("https://gatepass.test/api/cron/tick", { headers: authorization ? { authorization } : {} }));

  it.each([
    ["GET", GET],
    ["POST", POST],
  ])("runs on %s only with the secret", async (_, handler) => {
    for (const bad of [undefined, "Bearer wrong", `Basic ${process.env.CRON_SECRET}`, `Bearer ${process.env.CRON_SECRET}x`]) {
      expect((await call(handler, bad)).status).toBe(401);
    }
    expect(await countRows("task_runs")).toBe(0);
    const response = await call(handler, `Bearer ${process.env.CRON_SECRET}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toHaveProperty("expired", 0);
  });
});

describe("jobs that kill their runner", () => {
  it("are given up after a fixed number of claims", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await enqueue(db, "refund.submit", { refund_id: 1 });
    await db.run(sql`UPDATE ${T.jobs} SET attempts = 8, locked_until = now() - interval '1 second'`);
    expect(await runDueJobs()).toEqual({ done: 0, failed: 0 });
    expect(await buryCrashedJobs()).toBe(1);
    expect(await jobs()).toMatchObject([{ status: "dead" }]);
    error.mockRestore();
  });
});
