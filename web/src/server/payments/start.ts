import "server-only";
import { config } from "@/server/config";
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
 * One Paystack transaction per order, using the order reference. Two clicks on
 * "Pay" cannot start two transactions: the first request claims the payment
 * row (unique order_id) before calling Paystack.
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

  const claim = await db.row<{ id: number }>(sql`
    INSERT INTO ${T.payments} AS p (order_id, provider, reference, amount_kobo, currency, status)
    VALUES (${order.id}, 'paystack', ${order.reference}, ${order.total_kobo}, ${order.currency}, 'initializing')
    ON CONFLICT (order_id) DO UPDATE SET updated_at = now()
      WHERE p.status = 'initializing' AND p.updated_at < now() - make_interval(secs => ${STALE_CLAIM_SECONDS})
    RETURNING id`);

  if (!claim) {
    const payment = await db.row<PaymentRow>(sql`SELECT * FROM ${T.payments} WHERE order_id = ${order.id}`);
    if (payment?.status === "initialized" && payment.authorization_url) return payment.authorization_url;
    throw new AppError(
      409,
      !payment || payment.status === "initializing" ? "Payment is starting. Please try again in a moment." : "This order already has a completed payment attempt.",
      "payment_in_progress",
    );
  }

  let url: string;
  try {
    url = await initializeTransaction({
      reference: order.reference,
      email: order.buyer_email,
      amountKobo: order.total_kobo,
      currency: order.currency,
      callbackUrl: `${config.appUrl()}/orders/${order.id}/return`,
      metadata: { order_id: order.id },
    });
  } catch (error) {
    // Give the claim back so the buyer can try again.
    await db.run(sql`DELETE FROM ${T.payments} WHERE id = ${claim.id} AND status = 'initializing'`);
    if (!(error instanceof PaystackError)) throw error;
    console.warn("Could not start Paystack payment.", { order_id: order.id, error: error.message });
    throw new AppError(502, "The payment service is not responding. Please try again.", "payment_provider_unavailable");
  }

  await db.run(sql`
    UPDATE ${T.payments} SET status = 'initialized', authorization_url = ${url}, updated_at = now()
    WHERE id = ${claim.id} AND status = 'initializing'`);
  // Make sure the hold does not lapse while the buyer is on Paystack. Only
  // this first call extends it, so it cannot be stretched forever.
  await db.run(sql`
    UPDATE ${T.orders} SET expires_at = now() + make_interval(mins => ${PAYMENT_WINDOW_MINUTES}), updated_at = now()
    WHERE id = ${order.id} AND status = 'pending' AND expires_at < now() + make_interval(mins => ${PAYMENT_WINDOW_MINUTES})`);
  return url;
}
