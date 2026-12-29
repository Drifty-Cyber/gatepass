import "server-only";
import { randomUUID } from "node:crypto";
import { freeLapsedStock, type ItemRow, itemsOf, returnHeldStock } from "@/server/checkout/release";
import { T, transaction, type Tx } from "@/server/db/client";
import type { OrderRow, OrderStatus, PaymentRow } from "@/server/db/rows";
import { join, sql } from "@/server/db/sql";
import { enqueue, runJobsAfterResponse } from "@/server/jobs/queue";
import { statsChanged } from "@/server/live/broadcast";
import type { VerifiedTransaction } from "@/server/payments/paystack";

export type ConfirmOutcome = "issued" | "already_handled" | "refund_started" | "needs_review" | "not_paid";

const SETTLED: OrderStatus[] = ["paid", "refund_pending", "refunded", "needs_review"];

/**
 * Turns a verified Paystack payment into tickets, exactly once.
 *
 * Called from three places that can fire at the same moment: the webhook, the
 * buyer returning from Paystack, and reconciliation. All of them lock the
 * order row first, so they run one at a time and every later call sees the
 * order already handled.
 *
 * Outcomes for a successful charge:
 * - Order still pending: held stock becomes sold, tickets are issued.
 * - Hold already expired or cancelled: try to take the stock again. If it is
 *   gone, or the event was cancelled, refund the buyer.
 * - Amount, currency or reference does not match: issue nothing and flag the
 *   order for a person to review.
 */
export async function confirmPayment(paymentId: number, orderId: string, paid: VerifiedTransaction): Promise<ConfirmOutcome> {
  let outcome: ConfirmOutcome;
  try {
    outcome = await confirmOnce(paymentId, orderId, paid, false);
  } catch (error) {
    if (!(error instanceof NoStock)) throw error;
    // Nothing was written. Holds that have run out must not cost a buyer who
    // paid their tickets, so free those before deciding on a refund.
    for (const item of error.items) await freeLapsedStock(item.ticket_type_id, item.quantity);
    outcome = await confirmOnce(paymentId, orderId, paid, true);
  }
  await afterOutcome(outcome, orderId);
  return outcome;
}

function confirmOnce(paymentId: number, orderId: string, paid: VerifiedTransaction, refundIfGone: boolean): Promise<ConfirmOutcome> {
  return transaction(async (tx): Promise<ConfirmOutcome> => {
    const order = await lockOrder(tx, orderId);
    const payment = await tx.row<PaymentRow>(sql`SELECT * FROM ${T.payments} WHERE id = ${paymentId} AND order_id = ${orderId} FOR UPDATE`);
    if (!payment) throw new Error(`Payment ${paymentId} does not belong to order ${orderId}.`);

    // First, so a late webhook about a since refunded charge ("reversed") is not retried.
    if (SETTLED.includes(order.status)) return "already_handled";
    if (paid.status !== "success") {
      if (paid.status === "failed" || paid.status === "reversed") {
        await tx.run(sql`
          UPDATE ${T.payments} SET status = 'failed', last_checked_at = now(), updated_at = now()
          WHERE id = ${payment.id} AND status IN ('initializing', 'initialized')`);
      }
      return "not_paid";
    }

    const wasHolding = order.status === "pending";
    await tx.run(sql`
      UPDATE ${T.payments} SET status = 'success', provider_transaction_id = ${paid.transactionId}, channel = ${paid.channel},
        paid_amount_kobo = ${paid.amountKobo}, paid_at = coalesce(${paid.paidAt}::timestamptz, now()), last_checked_at = now(), updated_at = now()
      WHERE id = ${payment.id}`);
    const items = await itemsOf(tx, order.id);

    if (paid.reference !== payment.reference || paid.amountKobo !== order.total_kobo || paid.currency !== order.currency) {
      if (wasHolding) await returnHeldStock(tx, items);
      await setStatus(tx, order.id, "needs_review");
      console.error("Payment does not match order; nothing issued. Needs a person.", {
        order_id: order.id,
        expected: [order.total_kobo, order.currency],
        paid: [paid.amountKobo, paid.currency],
      });
      return "needs_review";
    }

    if (await eventCancelled(tx, order.event_id)) {
      if (wasHolding) await returnHeldStock(tx, items);
      await enqueue(tx, "mail.event_cancelled", { order_id: order.id }, `mail.event_cancelled:${order.id}`);
      return startRefund(tx, order, payment.id, paid.amountKobo, "event_cancelled");
    }

    if (wasHolding) await convertHeldToSold(tx, items);
    else if (!(await retakeStock(tx, items))) {
      if (!refundIfGone) throw new NoStock(items);
      return startRefund(tx, order, payment.id, paid.amountKobo, "sold_out_after_hold_expired");
    }

    await issue(tx, order, items);
    return "issued";
  });
}

/** Free orders skip Paystack but follow the same rules. */
export async function confirmFreeOrder(orderId: string): Promise<ConfirmOutcome> {
  const outcome = await transaction(async (tx): Promise<ConfirmOutcome> => {
    const order = await lockOrder(tx, orderId);
    if (order.status !== "pending" || order.total_kobo !== 0) return "already_handled";
    const items = await itemsOf(tx, order.id);
    if (await eventCancelled(tx, order.event_id)) {
      await returnHeldStock(tx, items);
      await tx.run(sql`UPDATE ${T.orders} SET status = 'cancelled', released_at = now(), updated_at = now() WHERE id = ${order.id}`);
      return "not_paid";
    }
    await convertHeldToSold(tx, items);
    await issue(tx, order, items);
    return "issued";
  });
  await afterOutcome(outcome, orderId);
  return outcome;
}

/**
 * The share lock makes a cancellation wait for this transaction, or this one
 * for it. So tickets are never issued behind the back of the job that refunds
 * the buyers of a cancelled event. Taken after the order and before ticket types.
 */
async function eventCancelled(tx: Tx, eventId: number): Promise<boolean> {
  const event = await tx.row<{ status: string }>(sql`SELECT status FROM ${T.events} WHERE id = ${eventId} FOR SHARE`);
  return event?.status === "cancelled";
}

async function lockOrder(tx: Tx, id: string): Promise<OrderRow> {
  const order = await tx.row<OrderRow>(sql`SELECT * FROM ${T.orders} WHERE id = ${id} FOR UPDATE`);
  if (!order) throw new Error(`Order ${id} does not exist.`);
  return order;
}

async function afterOutcome(outcome: ConfirmOutcome, orderId: string): Promise<void> {
  if (outcome === "issued" || outcome === "refund_started") runJobsAfterResponse();
  if (outcome === "issued") statsChanged({ orderId });
}

async function convertHeldToSold(tx: Tx, items: readonly ItemRow[]): Promise<void> {
  for (const item of items) {
    await tx.run(sql`
      UPDATE ${T.ticket_types} SET reserved = reserved - ${item.quantity}, sold = sold + ${item.quantity}, updated_at = now()
      WHERE id = ${item.ticket_type_id}`);
  }
}

class NoStock extends Error {
  constructor(readonly items: readonly ItemRow[]) {
    super("Not enough stock left.");
  }
}

/**
 * The hold lapsed before the money arrived. Take the stock again with the
 * same guard as checkout: all or nothing, inside a savepoint.
 */
async function retakeStock(tx: Tx, items: readonly ItemRow[]): Promise<boolean> {
  try {
    await tx.savepoint(async (sp) => {
      for (const item of items) {
        const taken = await sp.run(sql`
          UPDATE ${T.ticket_types} SET sold = sold + ${item.quantity}, updated_at = now()
          WHERE id = ${item.ticket_type_id} AND sold + reserved + ${item.quantity} <= capacity`);
        if (taken === 0) throw new NoStock(items);
      }
    });
    return true;
  } catch (error) {
    if (error instanceof NoStock) return false;
    throw error;
  }
}

/** Tickets, the paid status and the email job commit together or not at all. */
async function issue(tx: Tx, order: OrderRow, items: readonly ItemRow[]): Promise<void> {
  const rows = items.flatMap((item) =>
    Array.from({ length: item.quantity }, () => sql`(${randomUUID()}, ${order.id}, ${item.ticket_type_id}, ${order.event_id})`),
  );
  await tx.run(sql`INSERT INTO ${T.tickets} (id, order_id, ticket_type_id, event_id) VALUES ${join(rows)}`);
  await tx.run(sql`UPDATE ${T.orders} SET status = 'paid', paid_at = now(), updated_at = now() WHERE id = ${order.id}`);
  await enqueue(tx, "mail.tickets", { order_id: order.id }, `mail.tickets:${order.id}`);
}

async function startRefund(tx: Tx, order: OrderRow, paymentId: number, amountKobo: number, reason: string): Promise<ConfirmOutcome> {
  // The order row is locked and payment_id is unique, so there is one refund per payment.
  await tx.run(sql`
    INSERT INTO ${T.refunds} (payment_id, amount_kobo, reason) VALUES (${paymentId}, ${amountKobo}, ${reason})
    ON CONFLICT (payment_id) DO NOTHING`);
  const refund = await tx.row<{ id: number }>(sql`SELECT id FROM ${T.refunds} WHERE payment_id = ${paymentId}`);
  await setStatus(tx, order.id, "refund_pending");
  await enqueue(tx, "refund.submit", { refund_id: refund!.id }, `refund:${refund!.id}`);
  return "refund_started";
}

const setStatus = (tx: Tx, id: string, status: OrderStatus) =>
  tx.run(sql`UPDATE ${T.orders} SET status = ${status}, updated_at = now() WHERE id = ${id}`);
