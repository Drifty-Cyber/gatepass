import { afterEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/webhooks/paystack/route";
import { db, T } from "@/server/db/client";
import type { OrderRow } from "@/server/db/rows";
import { sql } from "@/server/db/sql";
import { runDueJobs } from "@/server/jobs/queue";
import { MAX_WEBHOOK_BYTES, processPaystackWebhook } from "@/server/payments/webhook";
import { countRows, fresh, jobsOf } from "./support/factories";
import { heldOrder, sign, startedPayment, fakePaystack } from "./support/paystack";

const paystack = fakePaystack();
afterEach(() => {
  delete process.env.PAYSTACK_WEBHOOK_IPS;
  vi.restoreAllMocks();
});
const quiet = () => (["info", "warn", "error"] as const).forEach((level) => vi.spyOn(console, level).mockImplementation(() => {}));

const request = (body: string | Uint8Array, headers: Record<string, string>) =>
  new Request("https://gatepass.test/api/webhooks/paystack", { method: "POST", body: body as BodyInit, headers });
const send = (body: string | Uint8Array, signature: string | null = sign(body), headers: Record<string, string> = {}) =>
  POST(request(body, { "x-forwarded-for": "52.31.139.75", ...(signature === null ? {} : { "x-paystack-signature": signature }), ...headers }));
const charge = (reference: string, extra: Record<string, unknown> = {}) => JSON.stringify({ event: "charge.success", data: { reference, ...extra } });
const events = () => db.rows<{ id: number; processed_at: Date | null; processing_error: string | null }>(sql`SELECT * FROM ${T.webhook_events} ORDER BY id`);
const orderStatus = async (id: string) => (await fresh<OrderRow>("orders", id)).status;
const dueNow = () => db.run(sql`UPDATE ${T.jobs} SET run_at = now(), locked_until = NULL`);
async function awaiting() {
  const held = await heldOrder();
  await startedPayment(held.order);
  return held;
}

describe("accepting webhooks", () => {
  it("rejects unsigned or wrongly signed webhooks without storing them", async () => {
    quiet();
    const body = charge("GP-X");
    for (const signature of [null, "", "abc", sign(body, "sk_test_wrong"), sign(`${body} `)]) {
      expect((await send(body, signature)).status).toBe(401);
    }
    expect(await countRows("webhook_events")).toBe(0);
    expect(await countRows("jobs")).toBe(0);
  });

  it("accepts an upper case signature", async () => {
    const body = charge("GP-X");
    expect((await send(body, sign(body).toUpperCase())).status).toBe(200);
  });

  it("refuses everything when no secret key is set", async () => {
    quiet();
    const body = charge("GP-X");
    const signature = sign(body, "");
    process.env.PAYSTACK_SECRET_KEY = "";
    expect((await send(body, signature)).status).toBe(401);
  });

  it("can be limited to Paystack IP addresses", async () => {
    quiet();
    process.env.PAYSTACK_WEBHOOK_IPS = "52.31.139.75, 52.49.173.169";
    expect((await send(charge("GP-X"), undefined, { "x-forwarded-for": "203.0.113.5" })).status).toBe(403);
    expect((await send(charge("GP-X"), undefined, { "x-forwarded-for": "52.31.139.75, 203.0.113.5" })).status).toBe(403);
    expect((await send(charge("GP-X"))).status).toBe(200);
  });

  it("refuses a body over the limit, whatever Content-Length says", async () => {
    const body = charge("x".repeat(MAX_WEBHOOK_BYTES));
    expect((await send(body, sign(body), { "content-length": "10" })).status).toBe(413);
    expect(await countRows("webhook_events")).toBe(0);
  });

  it.each([
    ["not JSON", "nope"],
    ["an array", "[]"],
    ["null", "null"],
    ["without an event", JSON.stringify({ data: {} })],
    ["with data that is a list", JSON.stringify({ event: "charge.success", data: [] })],
    ["not valid UTF-8", new Uint8Array([0x7b, 0xff, 0x7d])],
  ])("rejects a signed body that is %s", async (_, body) => {
    expect((await send(body)).status).toBe(400);
    expect(await countRows("webhook_events")).toBe(0);
  });

  it("stops one address after 600 calls a minute", async () => {
    quiet();
    await send(charge("GP-X"));
    await db.run(sql`UPDATE ${T.rate_limits} SET hits = 600`);
    const response = await send(charge("GP-Y"));
    expect(response.status).toBe(429);
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
  });
});

describe("text the database cannot store", () => {
  it.each([
    ["a NUL in the reference", { event: "charge.success", data: { reference: "GP-\0" } }],
    ["a NUL in the event", { event: "charge\0success", data: { reference: "GP-X" } }],
    ["a NUL in a refund's reference", { event: "refund.processed", data: { transaction_reference: "\0" } }],
    ["a NUL in a nested reference", { event: "refund.failed", data: { transaction: { reference: "GP\0" } } }],
    ["half an emoji", { event: "charge.success", data: { reference: "GP-\ud83d" } }],
  ])("answers 400 for %s, even when signed", async (_name, payload) => {
    expect((await send(JSON.stringify(payload))).status).toBe(400);
    expect(await countRows("webhook_events")).toBe(0);
  });

  it("does not lose a payment over a field that is never stored", async () => {
    const { order } = await awaiting();
    expect((await send(charge(order.reference, { customer: { first_name: "A\0" }, metadata: "\ud83d" }))).status).toBe(200);
    await runDueJobs();
    expect(await orderStatus(order.id)).toBe("paid");
  });

  it("keeps only the reference, wherever a refund carries it", async () => {
    await send(JSON.stringify({ event: "refund.processed", data: { transaction: { reference: "GP-N", customer: "x" }, reference: { a: 1 } } }));
    expect((await fresh<{ payload: unknown }>("webhook_events", 1)).payload).toEqual({ data: { transaction_reference: "GP-N" } });
  });
});

describe("processing webhooks", () => {
  it("issues tickets from charge.success after checking with Paystack", async () => {
    const { order } = await awaiting();
    const response = await send(charge(order.reference, { amount: order.total_kobo }));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    await runDueJobs();
    expect(await orderStatus(order.id)).toBe("paid");
    expect((await events())[0].processed_at).not.toBeNull();
    expect(paystack.count("verify", order.reference)).toBe(1);
  });

  it("stores a retried webhook once", async () => {
    const { order } = await awaiting();
    const body = charge(order.reference);
    const answers = await Promise.all(Array.from({ length: 5 }, () => send(body)));
    expect(answers.map((a) => a.status)).toEqual([200, 200, 200, 200, 200]);
    expect(await countRows("webhook_events")).toBe(1);
    expect(await jobsOf("webhook.paystack")).toHaveLength(1);
    await runDueJobs();
    await send(body);
    expect(await jobsOf("webhook.paystack")).toHaveLength(0);
    expect(await countRows("tickets")).toBe(2);
  });

  it("does not trust the webhook body over Paystack verify, and tries again", async () => {
    quiet();
    const { order } = await awaiting();
    paystack.reports(order.reference, { status: "abandoned" });
    await send(charge(order.reference, { status: "success" }));
    await runDueJobs();
    expect(await orderStatus(order.id)).toBe("pending");
    expect(await countRows("tickets")).toBe(0);
    expect((await events())[0]).toMatchObject({ processed_at: null, processing_error: "Charge not confirmed by Paystack yet." });

    paystack.reports(order.reference, { status: "success" });
    await dueNow();
    await runDueJobs();
    expect(await orderStatus(order.id)).toBe("paid");
    expect((await events())[0]).toMatchObject({ processing_error: null });
  });

  it("is picked up again when the function died midway", async () => {
    const { order } = await awaiting();
    await send(charge(order.reference));
    // A runner claimed the job and vanished: attempts counted, lease still held.
    await db.run(sql`UPDATE ${T.jobs} SET attempts = attempts + 1, locked_until = now() + interval '2 minutes'`);
    expect(await runDueJobs()).toEqual({ done: 0, failed: 0 });
    await db.run(sql`UPDATE ${T.jobs} SET locked_until = now() - interval '1 second'`);
    // The webhook, then the ticket email it queued.
    expect(await runDueJobs()).toEqual({ done: 2, failed: 0 });
    expect(await orderStatus(order.id)).toBe("paid");
  });

  it("queues it again on a resend when the first job gave up", async () => {
    const { order } = await awaiting();
    const body = charge(order.reference);
    await send(body);
    await db.run(sql`UPDATE ${T.jobs} SET status = 'dead'`);
    await send(body);
    await runDueJobs();
    expect(await orderStatus(order.id)).toBe("paid");
  });

  it("changes nothing when run twice", async () => {
    const { order } = await awaiting();
    await send(charge(order.reference));
    const [event] = await events();
    await Promise.all([processPaystackWebhook(event.id), processPaystackWebhook(event.id)]);
    expect(await countRows("tickets")).toBe(2);
    expect(await jobsOf("mail.tickets")).toHaveLength(1);
  });

  it.each([
    ["an unknown reference", { event: "charge.success", data: { reference: "GP-NOBODY" } }],
    ["a reference that is an object", { event: "charge.success", data: { reference: { a: 1 } } }],
    ["an event we do not use", { event: "transfer.success", data: {} }],
    ["a refund for nothing", { event: "refund.processed", data: {} }],
  ])("marks %s as dealt with", async (_, payload) => {
    quiet();
    await send(JSON.stringify(payload));
    await runDueJobs();
    expect((await events())[0].processed_at).not.toBeNull();
    expect(paystack.count()).toBe(0);
  });

  it.each([
    ["transaction_reference", (reference: string) => ({ transaction_reference: reference })],
    ["a nested transaction", (reference: string) => ({ transaction: { reference } })],
  ])("marks the order refunded when Paystack confirms the refund by %s", async (_, data) => {
    const { order, event } = await awaiting();
    await db.run(sql`UPDATE ${T.events} SET status = 'cancelled' WHERE id = ${event.id}`);
    await send(charge(order.reference));
    await runDueJobs();
    await send(JSON.stringify({ event: "refund.processed", data: data(order.reference) }));
    await runDueJobs();
    expect(await orderStatus(order.id)).toBe("refunded");
    expect(await db.row(sql`SELECT status FROM ${T.refunds}`)).toEqual({ status: "processed" });
  });

  it("keeps a failed refund visible", async () => {
    quiet();
    const { order, event } = await awaiting();
    await db.run(sql`UPDATE ${T.events} SET status = 'cancelled' WHERE id = ${event.id}`);
    await send(charge(order.reference));
    await runDueJobs();
    await send(JSON.stringify({ event: "refund.failed", data: { transaction_reference: order.reference } }));
    await runDueJobs();
    expect(await orderStatus(order.id)).toBe("refund_pending");
    expect(await db.row(sql`SELECT status FROM ${T.refunds}`)).toEqual({ status: "failed" });
  });
});
