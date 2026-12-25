import "server-only";
import { config } from "@/server/config";
import { randomString } from "@/server/crypto";
import { db, T } from "@/server/db/client";
import type { OrderRow, PaymentRow } from "@/server/db/rows";
import { sql } from "@/server/db/sql";
import { AppError } from "@/server/errors";
import { confirmFreeOrder } from "@/server/payments/confirm";
import { initializeTransaction, paystackConfigured, PaystackError } from "@/server/payments/paystack";

/** Time the buyer gets on Paystack's page, counted from when they start paying. */
export const PAYMENT_WINDOW_MINUTES = 10;
/** A claim this old belongs to a request that died before it got a checkout URL. */
const STALE_CLAIM_SECONDS = 60;

export const paymentsUnavailable = (): AppError =>
  new AppError(503, "Checkout is unavailable right now: online payments are not set up for this site.", "payments_unavailable");

/**
 * Returns where to send the buyer to pay: Paystack's hosted checkout, or null
 * when the order was free and is already confirmed.
 *
 * One payable Paystack transaction per order. Two clicks on "Pay" cannot start
 * two: the first request claims the payment row (unique order_id) before
 * calling Paystack. A retry after a lost answer uses a new reference, because
 * Paystack refuses to start the same one twice. That is safe: nobody was ever
 * given the page of the earlier one.
 */
export async function startPayment(orderId: string): Promise<string | null> {
  const order = await db.row<OrderRow & { payable: boolean; event_status: string }>(sql`
    SELECT o.*, (o.status = 'pending' AND o.expires_at > now()) AS payable, e.status AS event_status
    FROM ${T.orders} o JOIN ${T.events} e ON e.id = o.event_id WHERE o.id = ${orderId}`);
  if (!order?.payable) {
    throw new AppError(409, "This order can no longer be paid. Please start a new checkout.", "order_not_payable");
  }
  if (order.event_status !== "published") throw new AppError(409, "This event is not on sale.", "event_not_on_sale");

  if (order.total_kobo === 0) {
    await confirmFreeOrder(order.id);
    return null;
  }
  if (!paystackConfigured()) throw paymentsUnavailable();

  // No conflict target: requests at the same instant can collide on the unique
  // reference as well as on order_id, and either means another one was first.
  const claim =
    (await db.row<{ id: number; reference: string }>(sql`
      INSERT INTO ${T.payments} (order_id, provider, reference, amount_kobo, currency, status)
      VALUES (${order.id}, 'paystack', ${order.reference}, ${order.total_kobo}, ${order.currency}, 'initializing')
      ON CONFLICT DO NOTHING RETURNING id, reference`)) ??
    (await db.row<{ id: number; reference: string }>(sql`
      UPDATE ${T.payments} SET updated_at = now(), reference = ${`${order.reference}-${randomString(4, "23456789ABCDEFGHJKLMNPQRSTUVWXYZ")}`}
      WHERE order_id = ${order.id} AND status = 'initializing' AND updated_at < now() - make_interval(secs => ${STALE_CLAIM_SECONDS})
      RETURNING id, reference`));

  if (!claim) {
    const payment = await db.row<PaymentRow>(sql`SELECT * FROM ${T.payments} WHERE order_id = ${order.id}`);
    // After a declined card the buyer tries again on the same Paystack page.
    if ((payment?.status === "initialized" || payment?.status === "failed") && payment.authorization_url) return payment.authorization_url;
    throw new AppError(
      409,
      !payment || payment.status === "initializing" ? "Payment is starting. Please try again in a moment." : "This order already has a completed payment attempt.",
      "payment_in_progress",
    );
  }

  let url: string;
  try {
    url = await initializeTransaction({
      reference: claim.reference,
      email: order.buyer_email,
      amountKobo: order.total_kobo,
      currency: order.currency,
      callbackUrl: `${config.appUrl()}/orders/${order.id}/return`,
      metadata: { order_id: order.id },
    });
  } catch (error) {
    // Give the claim back, as if it were stale, so the buyer can try again now.
    await db.run(sql`
      UPDATE ${T.payments} SET updated_at = 'epoch' WHERE id = ${claim.id} AND reference = ${claim.reference} AND status = 'initializing'`);
    if (!(error instanceof PaystackError)) throw error;
    console.warn("Could not start Paystack payment.", { order_id: order.id, error: error.message });
    throw new AppError(502, "The payment service is not responding. Please try again.", "payment_provider_unavailable");
  }

  const saved = await db.run(sql`
    UPDATE ${T.payments} SET status = 'initialized', authorization_url = ${url}, updated_at = now()
    WHERE id = ${claim.id} AND reference = ${claim.reference} AND status = 'initializing'`);
  if (saved === 0) {
    // This request stalled so long that another took over the claim. Never send
    // a buyer to a payment page we have no record of.
    throw new AppError(409, "Payment is starting. Please try again in a moment.", "payment_in_progress");
  }
  // Make sure the hold does not lapse while the buyer is on Paystack. Only
  // this first call extends it, so it cannot be stretched forever.
  await db.run(sql`
    UPDATE ${T.orders} SET expires_at = now() + make_interval(mins => ${PAYMENT_WINDOW_MINUTES}), updated_at = now()
    WHERE id = ${order.id} AND status = 'pending' AND expires_at < now() + make_interval(mins => ${PAYMENT_WINDOW_MINUTES})`);
  return url;
}
