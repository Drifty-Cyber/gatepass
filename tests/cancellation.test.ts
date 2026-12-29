import { beforeEach, describe, expect, it, vi } from "vitest";
import { issueToken } from "@/server/auth/sessions";
import { getOrder } from "@/server/checkout/orders";
import { db, T, transaction } from "@/server/db/client";
import type { EventRow, OrderRow } from "@/server/db/rows";
import { sql } from "@/server/db/sql";
import { retryRefunds, settleCancelledEvent } from "@/server/events/cancellation";
import { cancelEvent } from "@/server/events/events";
import { eventStats } from "@/server/events/insights";
import { enqueue, runDueJobs, runDueJobsTogether } from "@/server/jobs/queue";
import type { Mail } from "@/server/mail/send";
import { confirmFreeOrder, confirmPayment } from "@/server/payments/confirm";
import { flagFailedRefunds, recordRefundResult } from "@/server/payments/refunds";
import { countRows, fresh, hours, jobsOf, makeEvent, makeOrder, makeStaff, makeTickets, makeType, makeUser } from "./support/factories";
import { fakePaystack, startedPayment, tokenOf } from "./support/paystack";

const outbox = vi.hoisted(() => [] as Mail[]);
vi.mock("@/server/mail/send", () => ({ sendMail: async (mail: Mail) => void outbox.push(mail) }));
const paystack = fakePaystack();
beforeEach(() => void (outbox.length = 0));

const signedIn = async (userId: number) => (await issueToken(db, { userId, name: "web", ability: "*", expiresAt: hours(1) })).token;
const status = async (order: Pick<OrderRow, "id">) => (await fresh<OrderRow>("orders", order.id)).status;
const refunds = () => db.rows<{ id: number; status: string; reason: string; amount_kobo: number; attempts: number }>(sql`SELECT * FROM ${T.refunds} ORDER BY id`);
const ticketStates = async (order: Pick<OrderRow, "id">) =>
  (await db.rows<{ status: string }>(sql`SELECT status FROM ${T.tickets} WHERE order_id = ${order.id}`)).map((ticket) => ticket.status);
const makeDue = () => db.run(sql`UPDATE ${T.jobs} SET run_at = now() WHERE status = 'queued'`);
const paidAs = (order: OrderRow) => ({
  reference: order.reference, status: "success", amountKobo: order.total_kobo, currency: order.currency, transactionId: order.reference, channel: "card", paidAt: new Date(),
});

async function buy(event: EventRow, typeId: number, quantity = 2): Promise<OrderRow> {
  const order = await makeOrder(event, { [typeId]: quantity });
  const payment = await startedPayment(order);
  expect(await confirmPayment(payment.id, order.id, paidAs(order))).toBe("issued");
  return order;
}

/** A published event with a paid order, and its ticket emails already sent. */
async function soldEvent() {
  const event = await makeEvent({ title: "Lagos Tech Fest" });
  const type = await makeType(event, { price_kobo: 1_000_000 });
  const order = await buy(event, type.id);
  const token = await signedIn(event.organiser_id);
  await runDueJobs();
  outbox.length = 0;
  return { event, type, order, token };
}

/** The refund ran out of tries, as when the Paystack balance is empty. */
async function failedRefund() {
  const sold = await soldEvent();
  paystack.always("refund", "*", { status: 400, body: { status: false, message: "Insufficient balance" } });
  await cancelEvent(sold.token, sold.event.id);
  await runDueJobs();
  for (let i = 0; i < 6; i++) {
    await makeDue();
    await runDueJobs();
  }
  await db.run(sql`UPDATE ${T.refunds} SET updated_at = now() - interval '1 hour'`);
  await flagFailedRefunds();
  expect(await status(sold.order)).toBe("needs_review");
  return sold;
}

describe("cancelling an event", () => {
  it("voids tickets, refunds in full and emails everyone who paid", async () => {
    const { event, type, order, token } = await soldEvent();
    const second = await buy(event, type.id, 1);
    await cancelEvent(token, event.id);
    await runDueJobs();

    expect(await status(order)).toBe("refund_pending");
    expect(await ticketStates(order)).toEqual(["void", "void"]);
    expect(await refunds()).toMatchObject([
      { status: "submitted", reason: "event_cancelled" },
      { status: "submitted", reason: "event_cancelled" },
    ]);
    const asked = paystack.calls.filter((call) => call.op === "refund").map(({ body }) => [body.transaction, body.amount]);
    expect(asked.sort()).toEqual([[order.reference, 2_000_000], [second.reference, 1_000_000]].sort());

    const mail = outbox.filter((m) => m.to === order.buyer_email);
    expect(mail).toHaveLength(1);
    expect(mail[0].subject).toBe("Cancelled: Lagos Tech Fest");
    expect(mail[0].text).toContain("20,000");
    expect(mail[0].text).toContain(`/orders/${order.id}/claim#t=`);
    // The second buyer's ticket email was still queued: it must not say "you're going" now.
    expect(outbox.filter((m) => m.to === second.buyer_email).map((m) => m.subject)).toEqual(["Cancelled: Lagos Tech Fest"]);

    await recordRefundResult(order.reference, "processed");
    expect(await status(order)).toBe("refunded");
    expect(await countRows("jobs")).toBe(0);
  });

  it("shows the buyer the cancellation and no QR code, even before the refund starts", async () => {
    const { event, order, token } = await soldEvent();
    await cancelEvent(token, event.id);
    expect(await getOrder(order.id, tokenOf(order), null)).toMatchObject({ status: "paid", event: { cancelled: true }, tickets: [], has_refund: false });
    await runDueJobs();
    expect(await getOrder(order.id, tokenOf(order), null)).toMatchObject({ status: "refund_pending", tickets: [], has_refund: true });
  });

  it("cancels free tickets with an email and no refund", async () => {
    const event = await makeEvent();
    const { order } = await makeTickets(event, 2);
    await cancelEvent(await signedIn(event.organiser_id), event.id);
    await runDueJobs();
    expect(await status(order)).toBe("cancelled");
    expect(await ticketStates(order)).toEqual(["void", "void"]);
    expect(await countRows("refunds")).toBe(0);
    expect(outbox.map((m) => m.text)).toEqual([expect.stringContaining("free")]);
  });

  it("refunds and emails nobody twice when the work is repeated or runs in parallel", async () => {
    const { event, type, token } = await soldEvent();
    for (let n = 0; n < 5; n++) await buy(event, type.id, 1);
    outbox.length = 0;
    await cancelEvent(token, event.id);
    const settled = await Promise.all(Array.from({ length: 4 }, () => settleCancelledEvent(event.id)));
    expect(settled.reduce((a, b) => a + b)).toBe(6);
    await enqueue(db, "event.cancelled", { event_id: event.id });
    await runDueJobsTogether();
    await runDueJobs();
    expect(paystack.count("refund")).toBe(6);
    expect(await countRows("refunds")).toBe(6);
    expect(outbox.filter((m) => m.subject.startsWith("Cancelled"))).toHaveLength(6);
  });

  it("finishes the job after a crash straight after the cancellation", async () => {
    const { event, order, token } = await soldEvent();
    await cancelEvent(token, event.id);
    expect(await jobsOf("event.cancelled")).toHaveLength(1);
    expect(await status(order)).toBe("paid");
    await runDueJobs(); // The scheduled tick, later.
    expect(await status(order)).toBe("refund_pending");
  });

  it("settles more orders than fit in one batch", async () => {
    const event = await makeEvent();
    const type = await makeType(event, { price_kobo: 0, capacity: 1000 });
    await db.run(sql`
      INSERT INTO ${T.orders} (id, reference, event_id, buyer_name, buyer_email, status, total_kobo, currency, idempotency_key, request_hash, access_token, expires_at)
      SELECT gen_random_uuid(), 'GP-' || n, ${event.id}, 'B', n || '@example.com', 'paid', 0, 'NGN', 'bulk-' || n, repeat('0', 64), 'x', now() FROM generate_series(1, 450) n`);
    await db.run(sql`INSERT INTO ${T.tickets} (id, order_id, ticket_type_id, event_id) SELECT gen_random_uuid(), id, ${type.id}, ${event.id} FROM ${T.orders}`);
    await db.run(sql`UPDATE ${T.events} SET status = 'cancelled' WHERE id = ${event.id}`);
    expect(await settleCancelledEvent(event.id)).toBe(450);
    expect(await jobsOf("mail.event_cancelled")).toHaveLength(450);
    expect(await db.row(sql`SELECT count(*) AS n FROM ${T.tickets} WHERE status = 'valid'`)).toEqual({ n: 0 });
  });

  it("touches neither other events nor events still on sale", async () => {
    const one = await soldEvent();
    const other = await soldEvent();
    await cancelEvent(one.token, one.event.id);
    await runDueJobs();
    expect(await settleCancelledEvent(other.event.id)).toBe(0);
    expect(await status(other.order)).toBe("paid");
    expect(await ticketStates(other.order)).toEqual(["valid", "valid"]);
    expect(paystack.count("refund")).toBe(1);
  });

  it("emails a buyer whose payment lands after the cancellation", async () => {
    const { event, type, token } = await soldEvent();
    const late = await makeOrder(event, { [type.id]: 1 });
    const payment = await startedPayment(late);
    await cancelEvent(token, event.id);
    expect(await confirmPayment(payment.id, late.id, paidAs(late))).toBe("refund_started");
    await runDueJobs();
    expect(outbox.filter((m) => m.to === late.buyer_email)).toHaveLength(1);
    expect(paystack.count("refund", late.reference)).toBe(1);
  });

  it("waits for a payment that is being confirmed at that moment, then refunds it", async () => {
    const { event, type } = await soldEvent();
    const order = await makeOrder(event, { [type.id]: 1 });
    const payment = await startedPayment(order);
    let confirming!: Promise<string>;
    let settling!: Promise<number>;
    let settled = false;
    await transaction(async (tx) => {
      // Holds the payment halfway: it has seen the event on sale but issued nothing yet.
      await tx.run(sql`SELECT 1 FROM ${T.ticket_types} WHERE id = ${type.id} FOR UPDATE`);
      confirming = confirmPayment(payment.id, order.id, paidAs(order));
      await new Promise((resolve) => setTimeout(resolve, 300));
      settling = db.run(sql`UPDATE ${T.events} SET status = 'cancelled' WHERE id = ${event.id}`).then(() => settleCancelledEvent(event.id)).finally(() => void (settled = true));
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(settled).toBe(false);
    });
    expect(await confirming).toBe("issued");
    expect(await settling).toBe(2);
    expect(await status(order)).toBe("refund_pending");
    expect(await ticketStates(order)).toEqual(["void"]);
  });

  it("issues no free tickets once the event is cancelled", async () => {
    const event = await makeEvent();
    const type = await makeType(event, { price_kobo: 0 });
    const order = await makeOrder(event, { [type.id]: 2 });
    await db.run(sql`UPDATE ${T.events} SET status = 'cancelled' WHERE id = ${event.id}`);
    expect(await confirmFreeOrder(order.id)).toBe("not_paid");
    expect(await status(order)).toBe("cancelled");
    expect(await countRows("tickets")).toBe(0);
    expect(await fresh("ticket_types", type.id)).toMatchObject({ reserved: 0, sold: 0 });
  });

  it("sends other buyers' tickets before a long queue of refunds and cancellation emails", async () => {
    const { event, type, token } = await soldEvent();
    for (let n = 0; n < 3; n++) await buy(event, type.id, 1);
    await runDueJobs();
    await cancelEvent(token, event.id);
    await settleCancelledEvent(event.id);
    outbox.length = 0;
    const elsewhere = await makeTickets(await makeEvent({ title: "Other" }));
    await runDueJobs({ max: 2 }); // The finished settle job, then the ticket email.
    expect(outbox.map((m) => [m.to, m.subject])).toEqual([[elsewhere.order.buyer_email, "Your tickets for Other"]]);
  });
});

describe("refunds that ran out of tries", () => {
  it("can be sent again by the owner, without a second refund for one that went through", async () => {
    const { event, order, token } = await failedRefund();
    expect((await eventStats(token, event.id)).totals).toMatchObject({ refunds_failed: 1, refunds_waiting: 0 });
    expect(await getOrder(order.id, tokenOf(order), null)).toMatchObject({ status: "needs_review", has_refund: true });

    // Paystack did make the refund, but its answer was lost.
    paystack.recover();
    paystack.refundIs(order.reference, "pending");
    const before = paystack.count("refund");
    expect(await retryRefunds(token, event.id)).toBe(1);
    await runDueJobs();
    expect(paystack.count("refund")).toBe(before);
    expect(await status(order)).toBe("refund_pending");
    expect((await refunds())[0].status).toBe("submitted");
  });

  it("go through once there is money in the balance, however often the button is pressed", async () => {
    const { event, order, token } = await failedRefund();
    paystack.recover();
    const before = paystack.count("refund");
    const pressed = await Promise.all([retryRefunds(token, event.id), retryRefunds(token, event.id)]);
    expect(pressed.sort()).toEqual([0, 1]);
    await runDueJobsTogether();
    expect(paystack.count("refund")).toBe(before + 1);
    await recordRefundResult(order.reference, "processed");
    expect(await retryRefunds(token, event.id)).toBe(0);
    expect(await status(order)).toBe("refunded");
  });

  it("can be retried by the owner only, and not without limit", async () => {
    const { event, token } = await failedRefund();
    const manager = await makeUser();
    await makeStaff(event, manager, "manager");
    await expect(retryRefunds(await signedIn(manager.id), event.id)).rejects.toMatchObject({ status: 403 });
    await expect(retryRefunds(await signedIn((await makeUser()).id), event.id)).rejects.toMatchObject({ status: 404 });
    await expect(retryRefunds("nonsense", event.id)).rejects.toMatchObject({ status: 401 });
    expect(await status((await db.row<OrderRow>(sql`SELECT * FROM ${T.orders}`))!)).toBe("needs_review");
    for (let n = 0; n < 10; n++) await retryRefunds(token, event.id);
    await expect(retryRefunds(token, event.id)).rejects.toMatchObject({ status: 429 });
  });

  it("leaves a payment of the wrong amount for a person", async () => {
    const { event, type, token } = await soldEvent();
    const odd = await makeOrder(event, { [type.id]: 1 });
    const payment = await startedPayment(odd);
    expect(await confirmPayment(payment.id, odd.id, { ...paidAs(odd), amountKobo: 5 })).toBe("needs_review");
    await cancelEvent(token, event.id);
    await runDueJobs();
    await retryRefunds(token, event.id);
    expect(await status(odd)).toBe("needs_review");
    expect((await eventStats(token, event.id)).totals).toMatchObject({ refunds_failed: 0, needs_review: 1 });
    expect(paystack.count("refund", odd.reference)).toBe(0);
  });
});
