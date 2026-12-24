import "server-only";
import { db, T, transaction } from "@/server/db/client";
import { sql } from "@/server/db/sql";
import { enqueue } from "@/server/jobs/queue";
import { fetchRefund, findRefund, paystackConfigured, refundTransaction } from "@/server/payments/paystack";

export const MAX_REFUND_ATTEMPTS = 6;
/** Paystack normally reports the result by webhook well before this. */
const CHECK_SUBMITTED_AFTER_HOURS = 6;
const DAY_MS = 86_400_000;

/**
 * Submits a refund to Paystack, which confirms it later with a
 * refund.processed webhook. Throws on failure so the job retries with backoff.
 * An earlier try may have reached Paystack although its answer was lost, so
 * every try after the first looks for that refund before asking for one.
 */
export async function submitRefund(refundId: number): Promise<void> {
  // Only pending or previously failed refunds are (re)submitted.
  const refund = await db.row<{ id: number; amount_kobo: number; attempts: number; created_at: Date; reference: string; transaction_id: string | null }>(sql`
    UPDATE ${T.refunds} r SET attempts = r.attempts + 1, updated_at = now()
    FROM ${T.payments} p
    WHERE r.id = ${refundId} AND p.id = r.payment_id AND r.status IN ('pending', 'failed')
    RETURNING r.id, r.amount_kobo, r.attempts, r.created_at, p.reference, p.provider_transaction_id AS transaction_id`);
  if (!refund) return;

  try {
    const earlier =
      refund.attempts > 1
        ? await findRefund({ reference: refund.reference, id: refund.transaction_id }, new Date(refund.created_at.getTime() - DAY_MS))
        : null;
    const providerId = earlier ? earlier.id : await refundTransaction(refund.reference, refund.amount_kobo);
    // The refund.processed webhook may already have arrived; never undo it.
    await db.run(sql`
      UPDATE ${T.refunds} SET status = 'submitted', provider_refund_id = ${providerId}, last_error = NULL, updated_at = now()
      WHERE id = ${refund.id} AND status IN ('pending', 'failed')`);
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
    await db.run(sql`
      UPDATE ${T.refunds} SET status = 'failed', last_error = ${message}, updated_at = now()
      WHERE id = ${refund.id} AND status IN ('pending', 'failed')`);
    throw error;
  }
}

/** Queues refunds that no job is working on, for example after a crash. */
export async function requeueStuckRefunds(): Promise<void> {
  const stuck = await db.rows<{ id: number }>(sql`
    SELECT id FROM ${T.refunds}
    WHERE status IN ('pending', 'failed') AND attempts < ${MAX_REFUND_ATTEMPTS} AND updated_at <= now() - interval '10 minutes'
    ORDER BY id LIMIT 100`);
  for (const { id } of stuck) await enqueue(db, "refund.submit", { refund_id: id }, `refund:${id}`);
}

/** Refunds that ran out of tries are shown to the organiser as needing a person. */
export async function flagFailedRefunds(): Promise<number> {
  return db.run(sql`
    UPDATE ${T.orders} o SET status = 'needs_review', updated_at = now()
    FROM ${T.payments} p JOIN ${T.refunds} r ON r.payment_id = p.id
    WHERE p.order_id = o.id AND o.status = 'refund_pending' AND r.status IN ('pending', 'failed')
      AND r.attempts >= ${MAX_REFUND_ATTEMPTS} AND r.updated_at <= now() - interval '10 minutes'`);
}

/** Asks about refunds whose result webhook never came. */
export async function reconcileRefunds(options: { limit?: number; budgetMs?: number } = {}): Promise<number> {
  if (!paystackConfigured()) return 0;
  const deadline = Date.now() + (options.budgetMs ?? 20_000);
  const waiting = await db.rows<{ id: number; provider_refund_id: string; reference: string }>(sql`
    SELECT r.id, r.provider_refund_id, p.reference FROM ${T.refunds} r JOIN ${T.payments} p ON p.id = r.payment_id
    WHERE r.status = 'submitted' AND r.provider_refund_id IS NOT NULL
      AND r.updated_at <= now() - make_interval(hours => ${CHECK_SUBMITTED_AFTER_HOURS})
    ORDER BY r.updated_at LIMIT ${options.limit ?? 100}`);
  let settled = 0;
  for (const refund of waiting) {
    if (Date.now() > deadline) break;
    // Back of the queue first, so one that errors cannot block the others.
    await db.run(sql`UPDATE ${T.refunds} SET updated_at = now() WHERE id = ${refund.id} AND status = 'submitted'`);
    try {
      const status = (await fetchRefund(refund.provider_refund_id))?.status;
      if (status === "processed" || status === "failed") {
        await recordRefundResult(refund.reference, status);
        settled++;
      }
    } catch (error) {
      console.warn("Could not check a refund; it will be checked again.", { refund_id: refund.id, error: error instanceof Error ? error.message : error });
    }
  }
  return settled;
}

/** Applies Paystack's refund.processed or refund.failed webhook. */
export async function recordRefundResult(reference: string, status: "processed" | "failed"): Promise<void> {
  await transaction(async (tx) => {
    const payment = await tx.row<{ id: number; order_id: string }>(sql`SELECT id, order_id FROM ${T.payments} WHERE reference = ${reference}`);
    if (!payment) return;
    const refund = await tx.row<{ id: number; status: string }>(sql`SELECT id, status FROM ${T.refunds} WHERE payment_id = ${payment.id} FOR UPDATE`);
    if (!refund || refund.status === "processed") return;
    await tx.run(sql`
      UPDATE ${T.refunds} SET status = ${status}, processed_at = ${status === "processed" ? new Date() : null}, updated_at = now()
      WHERE id = ${refund.id}`);
    if (status === "processed") {
      await tx.run(sql`
        UPDATE ${T.orders} SET status = 'refunded', updated_at = now() WHERE id = ${payment.order_id} AND status IN ('refund_pending', 'needs_review')`);
    } else {
      console.error("Paystack reports a refund failed. It is tried again until attempts run out, then flagged for review.", { refund_id: refund.id });
    }
  });
}
