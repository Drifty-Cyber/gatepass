import "server-only";
import { db, T, transaction } from "@/server/db/client";
import { sql } from "@/server/db/sql";
import { requireRole } from "@/server/events/access";
import { afterResponse, enqueueAll, runDueJobsTogether } from "@/server/jobs/queue";
import { MAX_REFUND_ATTEMPTS } from "@/server/payments/refunds";
import { limits, rateLimit } from "@/server/rate-limit";

/** Orders settled per transaction: short enough never to keep a buyer waiting on a lock. */
const BATCH = 200;
/** The page that cancels allows itself 180 seconds (maxDuration). */
const HEAD_START_MS = 100_000;

/**
 * Gives everyone who holds a ticket for a cancelled event their money back and
 * tells them. For each order the void tickets, the refund, its job and the
 * email job commit together, and only orders still marked paid are taken, so
 * running this twice, or in two places at once, refunds and emails nobody twice.
 *
 * It misses no late buyer: confirming a payment holds a share lock on the
 * event, so each one either commits before the cancellation, and is found
 * here, or sees the event cancelled and refunds the buyer itself.
 */
export async function settleCancelledEvent(eventId: number): Promise<number> {
  const event = await db.row<{ status: string }>(sql`SELECT status FROM ${T.events} WHERE id = ${eventId}`);
  if (event?.status !== "cancelled") return 0;
  let settled = 0;
  for (;;) {
    const taken = await settleBatch(eventId);
    settled += taken;
    if (taken < BATCH) return settled;
  }
}

type PaidOrder = { id: string; total_kobo: number; payment_id: number | null; paid_kobo: number | null };

function settleBatch(eventId: number): Promise<number> {
  return transaction(async (tx) => {
    const orders = await tx.rows<PaidOrder>(sql`
      SELECT o.id, o.total_kobo, p.id AS payment_id, coalesce(p.paid_amount_kobo, p.amount_kobo) AS paid_kobo
      FROM ${T.orders} o LEFT JOIN ${T.payments} p ON p.order_id = o.id AND p.status = 'success'
      WHERE o.event_id = ${eventId} AND o.status = 'paid' ORDER BY o.id LIMIT ${BATCH} FOR UPDATE OF o`);
    if (orders.length === 0) return 0;

    const free = orders.filter((order) => order.total_kobo === 0);
    const paid = orders.filter((order) => order.total_kobo > 0 && order.payment_id !== null);
    // Cannot happen, but guessing about money is worse than asking a person.
    const odd = orders.filter((order) => order.total_kobo > 0 && order.payment_id === null);
    const ids = (some: PaidOrder[]) => some.map((order) => order.id);
    const move = (some: PaidOrder[], status: string) =>
      tx.run(sql`UPDATE ${T.orders} SET status = ${status}, updated_at = now() WHERE id = ANY(${ids(some)}::uuid[])`);

    await tx.run(sql`
      UPDATE ${T.tickets} SET status = 'void', updated_at = now() WHERE order_id = ANY(${ids(orders)}::uuid[]) AND status = 'valid'`);
    if (free.length > 0) await move(free, "cancelled");
    if (odd.length > 0) {
      await move(odd, "needs_review");
      console.error("Paid orders without a payment on a cancelled event. Need a person.", { order_ids: ids(odd) });
    }
    if (paid.length > 0) {
      await move(paid, "refund_pending");
      // payment_id is unique: one refund per payment, whatever else goes wrong.
      const refunds = await tx.rows<{ id: number }>(sql`
        INSERT INTO ${T.refunds} (payment_id, amount_kobo, reason)
        SELECT payment_id, amount_kobo, 'event_cancelled'
        FROM unnest(${paid.map((o) => o.payment_id)}::bigint[], ${paid.map((o) => o.paid_kobo)}::bigint[]) AS owed (payment_id, amount_kobo)
        ON CONFLICT (payment_id) DO NOTHING RETURNING id`);
      await enqueueAll(tx, "refund.submit", refunds.map(({ id }) => ({ payload: { refund_id: id }, uniqueKey: `refund:${id}` })));
    }
    await enqueueAll(tx, "mail.event_cancelled", [...free, ...paid].map(({ id }) => ({ payload: { order_id: id }, uniqueKey: `mail.event_cancelled:${id}` })));
    return orders.length;
  });
}

/** Starts on the refunds as soon as the organiser has their answer. The jobs table finishes whatever is left. */
export function settleAfterResponse(eventId: number): void {
  afterResponse(async () => {
    const deadline = Date.now() + HEAD_START_MS;
    await settleCancelledEvent(eventId);
    await runDueJobsTogether({ budgetMs: Math.max(0, deadline - Date.now()), max: 2000 });
  });
}

/**
 * Starts again on refunds that ran out of tries, which usually means the
 * organiser's Paystack balance was too low. Attempts restart at one, not zero:
 * every try after the first looks for an earlier refund at Paystack before
 * asking for a new one, so a refund that did go through is never sent twice.
 */
export async function retryRefunds(token: string, id: number): Promise<number> {
  const { session, event } = await requireRole(token, id, "owner");
  await rateLimit(...limits.refundRetry(session.user.id));

  const retried = await transaction(async (tx) => {
    const refunds = await tx.rows<{ id: number; order_id: string }>(sql`
      UPDATE ${T.refunds} r SET status = 'pending', attempts = 1, updated_at = now()
      FROM ${T.payments} p JOIN ${T.orders} o ON o.id = p.order_id
      WHERE r.payment_id = p.id AND o.event_id = ${event.id} AND o.status = 'needs_review'
        AND r.status IN ('pending', 'failed') AND r.attempts >= ${MAX_REFUND_ATTEMPTS}
      RETURNING r.id, p.order_id`);
    await tx.run(sql`
      UPDATE ${T.orders} SET status = 'refund_pending', updated_at = now()
      WHERE id = ANY(${refunds.map((refund) => refund.order_id)}::uuid[]) AND status = 'needs_review'`);
    await enqueueAll(tx, "refund.submit", refunds.map((refund) => ({ payload: { refund_id: refund.id }, uniqueKey: `refund:${refund.id}` })));
    return refunds.length;
  });
  // Also picks up paid orders of an event cancelled before refunds were automatic.
  settleAfterResponse(event.id);
  return retried;
}
