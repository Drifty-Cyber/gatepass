import "server-only";
import { db, T } from "@/server/db/client";
import type { PaymentRow } from "@/server/db/rows";
import { sql } from "@/server/db/sql";
import { type ConfirmOutcome, confirmPayment } from "@/server/payments/confirm";
import { paystackConfigured, PaystackError, verifyTransaction } from "@/server/payments/paystack";

/**
 * Asks Paystack for the truth about a payment and acts on it. Used when the
 * buyer returns, by webhooks (as a second check) and by reconciliation.
 */
export async function verifyPayment(payment: Pick<PaymentRow, "id" | "order_id" | "reference" | "status">): Promise<ConfirmOutcome> {
  // No checkout URL was handed out yet, so nobody can have paid.
  if (payment.status === "initializing") return "not_paid";
  // Before asking, so one that always errors goes to the back of the queue.
  await db.run(sql`UPDATE ${T.payments} SET last_checked_at = now() WHERE id = ${payment.id}`);
  const paid = await verifyTransaction(payment.reference);
  return paid ? confirmPayment(payment.id, payment.order_id, paid) : "not_paid";
}

/** Webhooks get a head start before we poll. */
const MIN_AGE_MINUTES = 3;
/** Paystack sessions do not live this long; after it, stop asking. */
const GIVE_UP_AFTER_HOURS = 48;
/** A declined card can be retried on the same Paystack page, so keep looking for a while. */
const RECHECK_FAILED_HOURS = 6;
const PARALLEL = 3;

/**
 * The safety net: asks Paystack about every open payment, so a lost webhook
 * and a closed browser tab together still end in tickets.
 */
export async function reconcilePayments(options: { limit?: number; budgetMs?: number } = {}): Promise<{ checked: number; failures: number }> {
  if (!paystackConfigured()) return { checked: 0, failures: 0 };
  const deadline = Date.now() + (options.budgetMs ?? 25_000);
  const queue = await db.rows<PaymentRow>(sql`
    SELECT * FROM ${T.payments}
    WHERE created_at <= now() - make_interval(mins => ${MIN_AGE_MINUTES})
      AND (status = 'initialized' OR (status = 'failed' AND created_at > now() - make_interval(hours => ${RECHECK_FAILED_HOURS})))
    ORDER BY last_checked_at NULLS FIRST, id LIMIT ${options.limit ?? 100}`);
  let checked = 0;
  let failures = 0;

  const worker = async () => {
    for (let payment = queue.shift(); payment && Date.now() < deadline; payment = queue.shift()) {
      try {
        await verifyPayment(payment);
        checked++;
        // Only after a real answer: an outage must never make us stop asking.
        await db.run(sql`
          UPDATE ${T.payments} SET status = 'abandoned', updated_at = now()
          WHERE id = ${payment.id} AND status = 'initialized' AND created_at < now() - make_interval(hours => ${GIVE_UP_AFTER_HOURS})`);
      } catch (error) {
        failures++;
        const reason = error instanceof PaystackError ? error.message : error;
        console.warn("Could not verify a payment; it will be checked again.", { reference: payment.reference, reason });
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  return { checked, failures };
}
