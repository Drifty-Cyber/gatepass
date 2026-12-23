import "server-only";
import { db, T, transaction } from "@/server/db/client";
import { sql } from "@/server/db/sql";
import { enqueue } from "@/server/jobs/queue";
import { refundTransaction } from "@/server/payments/paystack";

export const MAX_REFUND_ATTEMPTS = 6;

/**
 * Submits a refund to Paystack, which confirms it later with a
 * refund.processed webhook. Throws on failure so the job retries with backoff.
 * Paystack itself refuses to refund more than was paid, so a repeat after a
 * crash cannot pay the buyer twice.
 */
export async function submitRefund(refundId: number): Promise<void> {
  // Only pending or previously failed refunds are (re)submitted.
  const refund = await db.row<{ id: number; amount_kobo: number; reference: string }>(sql`
    UPDATE ${T.refunds} r SET attempts = r.attempts + 1, updated_at = now()
    FROM ${T.payments} p
    WHERE r.id = ${refundId} AND p.id = r.payment_id AND r.status IN ('pending', 'failed')
    RETURNING r.id, r.amount_kobo, p.reference`);
  if (!refund) return;

  try {
    const providerId = await refundTransaction(refund.reference, refund.amount_kobo);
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
        UPDATE ${T.orders} SET status = 'refunded', updated_at = now() WHERE id = ${payment.order_id} AND status = 'refund_pending'`);
    } else {
      console.error("Paystack reports a refund failed; needs a person.", { refund_id: refund.id });
    }
  });
}
