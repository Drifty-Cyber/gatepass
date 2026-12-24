import { beforeEach, describe, expect, it, vi } from "vitest";
import { createOrder, getOrder, payForOrder, verifyOrder } from "@/server/checkout/orders";
import { releaseReservation } from "@/server/checkout/release";
import { db, T } from "@/server/db/client";
import type { OrderRow, PaymentRow, TicketTypeRow } from "@/server/db/rows";
import { sql } from "@/server/db/sql";
import { runDueJobs } from "@/server/jobs/queue";
import type { Mail } from "@/server/mail/send";
import { confirmFreeOrder, confirmPayment } from "@/server/payments/confirm";
import { flagFailedRefunds, reconcileRefunds, recordRefundResult, requeueStuckRefunds, submitRefund } from "@/server/payments/refunds";
import { startPayment } from "@/server/payments/start";
import { reconcilePayments } from "@/server/payments/verify";
import { publicEvent } from "@/server/events/public";
import { countRows, fresh, jobsOf, makeEvent, makeOrder, makeType } from "./support/factories";
import { heldOrder, lapse, refused, startedPayment, tokenOf, fakePaystack } from "./support/paystack";

const outbox = vi.hoisted(() => [] as Mail[]);
vi.mock("@/server/mail/send", () => ({ sendMail: async (mail: Mail) => void outbox.push(mail) }));

const paystack = fakePaystack();
beforeEach(() => void (outbox.length = 0));

type Refund = { id: number; payment_id: number; status: string; reason: string; amount_kobo: number; attempts: number; provider_refund_id: string | null; last_error: string | null };
const refunds = () => db.rows<Refund>(sql`SELECT * FROM ${T.refunds} ORDER BY id`);
const stock = async (type: TicketTypeRow) => {
  const { sold, reserved } = await fresh<TicketTypeRow>("ticket_types", type.id);
  return { sold, reserved };
};
const orderStatus = async (id: string) => (await fresh<OrderRow>("orders", id)).status;
const paymentRow = (id: number) => fresh<PaymentRow & { status: string; last_checked_at: Date | null }>("payments", id);
const pay = (order: OrderRow) => payForOrder(order.id, tokenOf(order), null);
const comeBack = (order: OrderRow) => verifyOrder(order.id, tokenOf(order), null);
const cancelEvent = (id: number) => db.run(sql`UPDATE ${T.events} SET status = 'cancelled' WHERE id = ${id}`);
const age = (paymentId: number, interval: string) =>
  db.run(sql`UPDATE ${T.payments} SET created_at = now() - ${interval}::interval WHERE id = ${paymentId}`);
const minutesLeft = async (id: string) => ((await fresh<OrderRow>("orders", id)).expires_at.getTime() - Date.now()) / 60_000;
const paid = (order: OrderRow, extra: Record<string, unknown> = {}) => ({
  reference: order.reference, status: "success", amountKobo: order.total_kobo, currency: order.currency,
  transactionId: "1", channel: "card", paidAt: new Date(), ...extra,
});
/** A paid-for order on a cancelled event: a refund is waiting to be sent. */
async function owedRefund() {
  const held = await heldOrder();
  const payment = await startedPayment(held.order);
  await cancelEvent(held.event.id);
  await confirmPayment(payment.id, held.order.id, paid(held.order));
  return { ...held, payment, refund: (await refunds())[0] };
}

describe("starting a payment", () => {
  it("initialises one Paystack transaction and reuses it on repeat clicks", async () => {
    const { order } = await heldOrder();
    const first = await pay(order);
    const second = await pay(order);

    expect(first.authorizationUrl).toBe(`https://checkout.paystack.com/${order.reference}`);
    expect(second.authorizationUrl).toBe(first.authorizationUrl);
    expect(paystack.count()).toBe(1);
    expect(paystack.calls[0].body).toMatchObject({
      reference: order.reference, amount: 2_000_000, currency: "NGN", callback_url: `https://gatepass.test/orders/${order.id}/return`,
    });
  });

  it("starts only one transaction when Pay is clicked many times at once", async () => {
    const { order } = await heldOrder();
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => startPayment(order.id)));
    expect(paystack.count("initialize")).toBe(1);
    expect(await countRows("payments")).toBe(1);
    for (const result of results) {
      if (result.status === "rejected") expect(result.reason).toMatchObject({ code: "payment_in_progress" });
    }
  });

  it("refuses politely when the payment reference is taken in the same instant", async () => {
    // What a losing click meets when it reaches the reference index first:
    // the reference exists, but no row for this order was there to conflict with.
    const [{ order }, other] = [await heldOrder(), await heldOrder()];
    await db.run(sql`INSERT INTO ${T.payments} (order_id, provider, reference, amount_kobo, currency, status)
      VALUES (${other.order.id}, 'paystack', ${order.reference}, 100, 'NGN', 'initializing')`);
    expect(await refused(startPayment(order.id))).toMatchObject({ status: 409, code: "payment_in_progress" });
    expect(paystack.count("initialize")).toBe(0);
    expect(await countRows("payments")).toBe(1);
  });

  it("gives the buyer time on Paystack by extending a nearly lapsed hold", async () => {
    const { order } = await heldOrder();
    await db.run(sql`UPDATE ${T.orders} SET expires_at = now() + interval '2 minutes' WHERE id = ${order.id}`);
    await pay(order);
    expect(await minutesLeft(order.id)).toBeGreaterThan(9);
  });

  it("cannot be used to extend a hold again and again", async () => {
    const { order } = await heldOrder();
    await pay(order);
    await db.run(sql`UPDATE ${T.orders} SET expires_at = now() + interval '1 minute' WHERE id = ${order.id}`);
    await db.run(sql`UPDATE ${T.payments} SET updated_at = now() - interval '1 hour'`);
    await pay(order);
    expect(await minutesLeft(order.id)).toBeLessThan(1.1);
    expect(paystack.count("initialize")).toBe(1);
  });

  it("takes over a claim left by a request that died, but not a fresh one", async () => {
    const { order } = await heldOrder();
    await db.run(sql`INSERT INTO ${T.payments} (order_id, provider, reference, amount_kobo, currency, status)
      VALUES (${order.id}, 'paystack', ${order.reference}, ${order.total_kobo}, 'NGN', 'initializing')`);
    expect(await refused(startPayment(order.id))).toMatchObject({ status: 409, code: "payment_in_progress" });
    await db.run(sql`UPDATE ${T.payments} SET updated_at = now() - interval '2 minutes'`);
    expect(await startPayment(order.id)).toContain(order.reference);
  });

  it.each([
    ["is down", { status: 500, body: { status: false, message: "Down" } }],
    ["cannot be reached", "network"],
    ["times out", "timeout"],
    ["answers with HTML", { raw: "<html>oops</html>" }],
    ["sends no URL", { body: { status: true, data: {} } }],
    ["sends a URL elsewhere", { body: { status: true, data: { authorization_url: "https://evil.example.com/pay" } } }],
    ["sends a look-alike host", { body: { status: true, data: { authorization_url: "https://checkout.paystack.com.evil.example/x" } } }],
  ] as const)("lets the buyer retry, without extending the hold, when Paystack %s", async (_, answer) => {
    const { order } = await heldOrder();
    await db.run(sql`UPDATE ${T.orders} SET expires_at = now() + interval '1 minute' WHERE id = ${order.id}`);
    paystack.next("initialize", "*", answer);
    expect(await refused(pay(order))).toMatchObject({ status: 502, code: "payment_provider_unavailable" });
    expect(await minutesLeft(order.id)).toBeLessThan(1.1);
    expect((await pay(order)).authorizationUrl).toContain(order.reference);
  });

  it("lets the buyer pay after Paystack started a transaction but its answer was lost", async () => {
    const { order } = await heldOrder();
    paystack.started(order.reference, { amount: order.total_kobo, currency: "NGN" });
    await refused(pay(order));
    const { authorizationUrl } = await pay(order);
    const payment = (await db.row<{ reference: string }>(sql`SELECT reference FROM ${T.payments} WHERE order_id = ${order.id}`))!;
    expect(payment.reference).toMatch(new RegExp(`^${order.reference}-[2-9A-Z]{4}$`));
    expect(authorizationUrl).toContain(payment.reference);
    expect((await comeBack(order)).status).toBe("paid");
  });

  it("sends the buyer back to the same page after a declined card", async () => {
    const { order } = await heldOrder();
    const { authorizationUrl } = await pay(order);
    paystack.reports(order.reference, { status: "failed" });
    await comeBack(order);
    expect((await pay(order)).authorizationUrl).toBe(authorizationUrl);
    expect(paystack.count("initialize")).toBe(1);
  });

  it("refuses expired holds and cancelled events", async () => {
    const expired = await heldOrder();
    const gone = await heldOrder();
    await lapse(expired.order.id);
    await cancelEvent(gone.event.id);
    expect(await refused(pay(expired.order))).toMatchObject({ status: 409, code: "order_not_payable" });
    expect(await refused(pay(gone.order))).toMatchObject({ status: 409, code: "event_not_on_sale" });
    expect(paystack.count()).toBe(0);
  });

  it("confirms free orders without Paystack, once", async () => {
    const { order, type } = await heldOrder({ quantity: 3, price: 0 });
    const result = await pay(order);
    expect(result.authorizationUrl).toBeNull();
    expect(result.order.status).toBe("paid");
    expect(await confirmFreeOrder(order.id)).toBe("already_handled");
    expect(paystack.count()).toBe(0);
    expect(await countRows("tickets")).toBe(3);
    expect(await stock(type)).toEqual({ sold: 3, reserved: 0 });
    expect(await jobsOf("mail.tickets")).toHaveLength(1);
  });

  it("never treats a paid order as free", async () => {
    const { order } = await heldOrder();
    expect(await confirmFreeOrder(order.id)).toBe("already_handled");
    expect(await countRows("tickets")).toBe(0);
  });

  it("will not run with a live key outside production", async () => {
    const { order } = await heldOrder();
    process.env.PAYSTACK_SECRET_KEY = "sk_live_real_money";
    expect(await refused(pay(order))).toMatchObject({ status: 503, code: "payments_unavailable" });
    expect(paystack.count()).toBe(0);
  });

  it("says checkout is unavailable without a key, and holds no seats for paid tickets", async () => {
    process.env.PAYSTACK_SECRET_KEY = "";
    const event = await makeEvent();
    const dear = await makeType(event, { price_kobo: 500_000, capacity: 5 });
    const free = await makeType(event, { price_kobo: 0, capacity: 5 });
    const order = (typeId: number, key: string) =>
      createOrder(event.slug, { buyer_name: "Ada", buyer_email: "ada@example.com", items: [{ ticket_type_id: typeId, quantity: 1 }] }, key, null);

    expect((await publicEvent(event.slug))!.payments_available).toBe(false);
    expect(await refused(order(dear.id, "no-key-order-000001"))).toMatchObject({ status: 503, code: "payments_unavailable" });
    expect(await stock(dear)).toEqual({ sold: 0, reserved: 0 });
    expect((await order(free.id, "no-key-order-000002")).order.status).toBe("pending");
    expect(paystack.count()).toBe(0);
  });

  it("skips reconciliation without a key", async () => {
    const { order } = await heldOrder();
    await age((await startedPayment(order)).id, "10 minutes");
    process.env.PAYSTACK_SECRET_KEY = "";
    expect(await reconcilePayments()).toEqual({ checked: 0, failures: 0 });
    expect(paystack.count("verify")).toBe(0);
  });
});

describe("confirming a payment", () => {
  it("issues tickets once when the buyer returns from Paystack", async () => {
    const { order, type } = await heldOrder();
    await startedPayment(order);
    const first = await comeBack(order);
    await comeBack(order);

    expect(first).toMatchObject({ status: "paid", payment_status: "success" });
    expect(first.tickets).toHaveLength(2);
    expect(first.tickets.every((t) => t.qr_payload)).toBe(true);
    expect(await countRows("tickets")).toBe(2);
    expect(await stock(type)).toEqual({ sold: 2, reserved: 0 });
    expect(await jobsOf("mail.tickets")).toHaveLength(1);
  });

  it.each([
    ["amount", { amount: 100 }],
    ["currency", { currency: "USD" }],
    ["reference", { reference: "GP-SOMEONEELSE" }],
    ["missing amount", { amount: null }],
  ])("issues nothing when the %s paid does not match", async (_, wrong) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { order, type } = await heldOrder();
    await startedPayment(order);
    paystack.reports(order.reference, wrong);

    expect((await comeBack(order)).status).toBe("needs_review");
    expect((await comeBack(order)).status).toBe("needs_review");
    expect(await countRows("tickets")).toBe(0);
    expect(await stock(type)).toEqual({ sold: 0, reserved: 0 });
    expect(await countRows("jobs")).toBe(0);
    log.mockRestore();
  });

  it.each(["failed", "reversed"])("leaves the hold alone when Paystack says the charge %s", async (status) => {
    const { order, type } = await heldOrder();
    const payment = await startedPayment(order);
    paystack.reports(order.reference, { status });
    expect((await comeBack(order)).status).toBe("pending");
    expect((await paymentRow(payment.id)).status).toBe("failed");
    expect(await stock(type)).toEqual({ sold: 0, reserved: 2 });
  });

  it("still issues tickets when a declined card is followed by a good one", async () => {
    const { order } = await heldOrder();
    await startedPayment(order);
    paystack.reports(order.reference, { status: "failed" });
    await comeBack(order);
    paystack.reports(order.reference, { status: "success" });
    expect((await comeBack(order)).status).toBe("paid");
  });

  it.each(["abandoned", "ongoing", "pending"])("changes nothing while the charge is %s", async (status) => {
    const { order } = await heldOrder();
    const payment = await startedPayment(order);
    paystack.reports(order.reference, { status });
    expect((await comeBack(order)).status).toBe("pending");
    expect((await paymentRow(payment.id)).status).toBe("initialized");
  });

  it.each([
    ["has no record of it", { status: 404, body: { status: false } }],
    ["sends empty data", { body: { status: true, data: null } }],
  ])("treats a payment as unpaid when Paystack %s", async (_, answer) => {
    const { order } = await heldOrder();
    await startedPayment(order);
    paystack.next("verify", order.reference, answer);
    expect((await comeBack(order)).status).toBe("pending");
  });

  it("asks a second time when verify hiccups once", async () => {
    const { order } = await heldOrder();
    await startedPayment(order);
    paystack.next("verify", order.reference, { status: 502, raw: "bad gateway" });
    expect((await comeBack(order)).status).toBe("paid");
    expect(paystack.count("verify")).toBe(2);
  });

  it("says verification is pending, and keeps the hold, when Paystack stays down", async () => {
    vi.spyOn(console, "warn").mockImplementationOnce(() => {});
    const { order, type } = await heldOrder();
    await startedPayment(order);
    paystack.always("verify", order.reference, "timeout");
    expect(await refused(comeBack(order))).toMatchObject({ status: 503, code: "verification_pending" });
    expect(await stock(type)).toEqual({ sold: 0, reserved: 2 });
  });

  it("still issues tickets for a late payment when stock is left", async () => {
    const { order, type } = await heldOrder({ capacity: 10 });
    await startedPayment(order);
    await lapse(order.id);
    await releaseReservation(order.id, "expired");
    expect(await stock(type)).toEqual({ sold: 0, reserved: 0 });

    expect((await comeBack(order)).status).toBe("paid");
    expect(await stock(type)).toEqual({ sold: 2, reserved: 0 });
    expect(await countRows("tickets")).toBe(2);
  });

  it("refunds a late payment once when the tickets have gone", async () => {
    const { order, type } = await heldOrder({ capacity: 2 });
    const payment = await startedPayment(order);
    await releaseReservation(order.id, "cancelled");
    await db.run(sql`UPDATE ${T.ticket_types} SET sold = 2 WHERE id = ${type.id}`);

    expect((await comeBack(order)).status).toBe("refund_pending");
    expect(await confirmPayment(payment.id, order.id, paid(order))).toBe("already_handled");
    expect(await countRows("tickets")).toBe(0);
    expect(await stock(type)).toEqual({ sold: 2, reserved: 0 });
    expect(await refunds()).toMatchObject([{ reason: "sold_out_after_hold_expired", amount_kobo: order.total_kobo }]);
    expect(await jobsOf("refund.submit")).toHaveLength(1);
  });

  it("takes back none of a late multi-type order when one type has gone", async () => {
    const event = await makeEvent();
    const a = await makeType(event, { capacity: 5 });
    const b = await makeType(event, { capacity: 1 });
    const order = await makeOrder(event, { [a.id]: 2, [b.id]: 1 });
    await startedPayment(order);
    await releaseReservation(order.id, "cancelled");
    await db.run(sql`UPDATE ${T.ticket_types} SET sold = 1 WHERE id = ${b.id}`);

    expect((await comeBack(order)).status).toBe("refund_pending");
    expect(await stock(a)).toEqual({ sold: 0, reserved: 0 });
    expect(await stock(b)).toEqual({ sold: 1, reserved: 0 });
  });

  it("does not take stock that another buyer is holding", async () => {
    const { event, order, type } = await heldOrder({ capacity: 2 });
    await startedPayment(order);
    await releaseReservation(order.id, "cancelled");
    await makeOrder(event, { [type.id]: 2 });
    expect((await comeBack(order)).status).toBe("refund_pending");
    expect(await stock(type)).toEqual({ sold: 0, reserved: 2 });
  });

  it("refunds payments for an event that was cancelled meanwhile", async () => {
    const { type, order } = await owedRefund();
    expect(await orderStatus(order.id)).toBe("refund_pending");
    expect(await stock(type)).toEqual({ sold: 0, reserved: 0 });
    expect((await refunds())[0].reason).toBe("event_cancelled");
  });

  it("rejects a payment that belongs to another order", async () => {
    const a = await heldOrder();
    const b = await heldOrder();
    const payment = await startedPayment(a.order);
    await expect(confirmPayment(payment.id, b.order.id, paid(b.order))).rejects.toThrow(/does not belong/);
    expect(await countRows("tickets")).toBe(0);
  });
});

describe("refunds", () => {
  it("submits to Paystack and retries failures", async () => {
    const { refund, payment } = await owedRefund();
    paystack.next("refund", payment.reference, { status: 500, body: { status: false, message: "Try later" } });

    await expect(submitRefund(refund.id)).rejects.toThrow("Paystack refund failed");
    expect((await refunds())[0]).toMatchObject({ status: "failed", attempts: 1 });
    await submitRefund(refund.id);
    expect((await refunds())[0]).toMatchObject({ status: "submitted", provider_refund_id: "701", attempts: 2, last_error: null });
    expect(paystack.calls.at(-1)!.body).toMatchObject({ transaction: payment.reference, amount: refund.amount_kobo });
  });

  it("asks Paystack only once when the job repeats after success", async () => {
    const { refund } = await owedRefund();
    await submitRefund(refund.id);
    await submitRefund(refund.id);
    expect(paystack.count("refund")).toBe(1);
  });

  it("cannot pay twice when the function died before recording the refund", async () => {
    const { refund, payment, order } = await owedRefund();
    await submitRefund(refund.id);
    await db.run(sql`UPDATE ${T.refunds} SET status = 'pending', provider_refund_id = NULL`);

    // It finds the refund it already asked for instead of asking again.
    await submitRefund(refund.id);
    expect((await refunds())[0]).toMatchObject({ status: "submitted", provider_refund_id: "701" });
    expect(paystack.count("refund")).toBe(1);
    await recordRefundResult(payment.reference, "processed");
    expect(await orderStatus(order.id)).toBe("refunded");
  });

  it("asks for no second refund when it cannot see whether there was a first", async () => {
    const { refund, payment } = await owedRefund();
    paystack.next("refund", payment.reference, "timeout");
    await expect(submitRefund(refund.id)).rejects.toThrow();
    paystack.always("refunds", "*", { status: 500, body: { status: false, message: "Down" } });
    await expect(submitRefund(refund.id)).rejects.toThrow("refund list failed");
    expect(paystack.count("refund")).toBe(1);
  });

  it("learns the result from Paystack when the webhook never comes", async () => {
    const { refund, payment, order } = await owedRefund();
    await submitRefund(refund.id);
    paystack.refundIs(payment.reference, "processed");
    expect(await reconcileRefunds()).toBe(0);
    await db.run(sql`UPDATE ${T.refunds} SET updated_at = now() - interval '7 hours'`);
    expect(await reconcileRefunds()).toBe(1);
    expect(await orderStatus(order.id)).toBe("refunded");
  });

  it("flags a refund for a person once its tries run out, and still accepts a late success", async () => {
    const { payment, order } = await owedRefund();
    expect(await flagFailedRefunds()).toBe(0);
    await db.run(sql`UPDATE ${T.refunds} SET status = 'failed', attempts = 6, updated_at = now() - interval '11 minutes'`);
    expect(await flagFailedRefunds()).toBe(1);
    expect(await orderStatus(order.id)).toBe("needs_review");
    await recordRefundResult(payment.reference, "processed");
    expect(await orderStatus(order.id)).toBe("refunded");
  });

  it("never downgrades a refund that the webhook already confirmed", async () => {
    const { refund, payment, order } = await owedRefund();
    await recordRefundResult(payment.reference, "processed");
    await recordRefundResult(payment.reference, "failed");
    await submitRefund(refund.id);
    expect((await refunds())[0].status).toBe("processed");
    expect(await orderStatus(order.id)).toBe("refunded");
    expect(paystack.count("refund")).toBe(0);
  });

  it("queues refunds that no job is working on, once, until attempts run out", async () => {
    await owedRefund();
    await db.run(sql`DELETE FROM ${T.jobs}`);
    await requeueStuckRefunds();
    expect(await jobsOf("refund.submit")).toHaveLength(0);
    await db.run(sql`UPDATE ${T.refunds} SET updated_at = now() - interval '11 minutes'`);
    await requeueStuckRefunds();
    await requeueStuckRefunds();
    expect(await jobsOf("refund.submit")).toHaveLength(1);
    await db.run(sql`DELETE FROM ${T.jobs}`);
    await db.run(sql`UPDATE ${T.refunds} SET attempts = 6`);
    await requeueStuckRefunds();
    expect(await jobsOf("refund.submit")).toHaveLength(0);
  });

  it("keeps the secret key out of logs, refunds and jobs when Paystack fails", async () => {
    const logged: unknown[] = [];
    const spies = (["log", "info", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation((...args) => void logged.push(args)));
    await owedRefund();
    paystack.always("refund", "*", "network");
    await runDueJobs();
    const stored = JSON.stringify([await refunds(), await db.rows(sql`SELECT * FROM ${T.jobs}`), logged.map(String), JSON.stringify(logged)]);
    spies.forEach((spy) => spy.mockRestore());
    expect(stored).toContain("Could not reach Paystack");
    expect(stored).not.toContain(process.env.PAYSTACK_SECRET_KEY);
  });
});

describe("reconciliation", () => {
  it("finds payments whose webhook never arrived, after a head start", async () => {
    const old = await heldOrder();
    const recent = await heldOrder();
    await age((await startedPayment(old.order)).id, "5 minutes");
    await startedPayment(recent.order);

    expect(await reconcilePayments()).toEqual({ checked: 1, failures: 0 });
    expect(await orderStatus(old.order.id)).toBe("paid");
    expect(await orderStatus(recent.order.id)).toBe("pending");
  });

  it("gives up after 48 hours only once Paystack has actually answered", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { order } = await heldOrder();
    const payment = await startedPayment(order);
    await age(payment.id, "49 hours");
    paystack.reports(order.reference, { status: "abandoned" });
    paystack.always("verify", order.reference, "network");
    expect(await reconcilePayments()).toEqual({ checked: 0, failures: 1 });
    expect((await paymentRow(payment.id)).status).toBe("initialized");
    paystack.recover();
    await reconcilePayments();
    expect((await paymentRow(payment.id)).status).toBe("abandoned");
    warn.mockRestore();
  });

  it("keeps checking a failed payment for six hours", async () => {
    const soon = await heldOrder();
    const late = await heldOrder();
    for (const [held, interval] of [[soon, "1 hour"], [late, "7 hours"]] as const) {
      await age((await startedPayment(held.order)).id, interval);
    }
    await db.run(sql`UPDATE ${T.payments} SET status = 'failed'`);
    await reconcilePayments();
    expect(await orderStatus(soon.order.id)).toBe("paid");
    expect(await orderStatus(late.order.id)).toBe("pending");
  });

  it("is not starved by a payment that errors every time", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const broken = await heldOrder();
    const good = await heldOrder();
    for (const held of [broken, good]) await age((await startedPayment(held.order)).id, "10 minutes");
    paystack.always("verify", broken.order.reference, { status: 400, body: { status: false, message: "Bad reference" } });

    await reconcilePayments({ limit: 1 });
    await reconcilePayments({ limit: 1 });
    warn.mockRestore();
    expect(await orderStatus(good.order.id)).toBe("paid");
  });
});

describe("tickets email", () => {
  it("lists the tickets and links back with the token in the URL fragment", async () => {
    const { order } = await heldOrder({ price: 0 });
    await confirmFreeOrder(order.id);
    await runDueJobs();

    expect(outbox).toHaveLength(1);
    expect(outbox[0].to).toBe(order.buyer_email);
    expect(outbox[0].html).toContain(order.reference);
    expect(outbox[0].html).toContain(`/orders/${order.id}/claim#t=${tokenOf(order)}`);
    expect(outbox[0].html).not.toContain("claim?");
    expect(outbox[0].html).not.toContain("?t=");
    expect((await getOrder(order.id, tokenOf(order), null)).status).toBe("paid");
  });
});
