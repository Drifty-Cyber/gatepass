import "server-only";
import { z } from "zod";
import { type Order, UUID_PATTERN } from "@/lib/types";
import { releaseReservation } from "@/server/checkout/release";
import { MAX_TICKETS_PER_ORDER, ORDER_TOKEN_CONTEXT, reserveTickets } from "@/server/checkout/reserve";
import { decrypt, safeEqual } from "@/server/crypto";
import { db, T } from "@/server/db/client";
import type { EventRow, OrderRow, PaymentRow } from "@/server/db/rows";
import { sql } from "@/server/db/sql";
import { AppError, invalid, notFound } from "@/server/errors";
import { paystackConfigured, PaystackError } from "@/server/payments/paystack";
import { paymentsUnavailable, startPayment } from "@/server/payments/start";
import { verifyPayment } from "@/server/payments/verify";
import { limits, rateLimit } from "@/server/rate-limit";
import { payloadsFor } from "@/server/scanning/signer";
import { email, id, parse, personName } from "@/server/validate";

/**
 * Everything a buyer can do with an order. Buyers have no account: the random
 * token they got at checkout is the only proof of ownership, and a wrong token
 * gets the same 404 as an order that does not exist.
 */

const RECHECK_SECONDS = 10;

const newOrder = z.object({
  buyer_name: personName("your name", 2, 120),
  buyer_email: email,
  items: z
    .array(
      z.object({
        ticket_type_id: id,
        quantity: z.coerce.number().int().min(1, "Choose at least 1 ticket.").max(MAX_TICKETS_PER_ORDER, `You can buy at most ${MAX_TICKETS_PER_ORDER} tickets in one order.`),
      }),
      { error: "Choose at least one ticket." },
    )
    .min(1, "Choose at least one ticket.")
    .max(20, "Choose fewer ticket types.")
    .refine((items) => new Set(items.map((i) => i.ticket_type_id)).size === items.length, "Each ticket type can be listed only once."),
});

export async function createOrder(slug: string, input: unknown, idempotencyKey: unknown, ip: string | null): Promise<{ order: Order; replayed: boolean }> {
  const given = (input as { buyer_email?: unknown } | null)?.buyer_email;
  await rateLimit(...limits.checkout(typeof given === "string" ? given.trim().toLowerCase().slice(0, 254) : "", ip));
  const data = parse(newOrder, input);
  if (typeof idempotencyKey !== "string" || !/^[A-Za-z0-9_-]{16,100}$/.test(idempotencyKey)) {
    throw invalid({ idempotency_key: ["Send a unique Idempotency-Key (16 to 100 letters, digits, - or _) with each checkout."] });
  }

  const event = await db.row<EventRow>(sql`SELECT * FROM ${T.events} WHERE slug = ${slug} AND status IN ('published', 'cancelled')`);
  if (!event) throw notFound("Event not found.");

  const quantities = new Map(data.items.map((item) => [item.ticket_type_id, item.quantity]));
  // Without Paystack keys a paid order could never be paid, so do not hold
  // seats for it. Free tickets still work.
  if (!paystackConfigured()) {
    const paid = await db.row(sql`
      SELECT 1 AS paid FROM ${T.ticket_types}
      WHERE event_id = ${event.id} AND price_kobo > 0 AND id = ANY(${[...quantities.keys()]}::bigint[]) LIMIT 1`);
    if (paid) throw paymentsUnavailable();
  }

  const result = await reserveTickets({ event, buyerName: data.buyer_name, buyerEmail: data.buyer_email, quantities, idempotencyKey });
  const order = await present(result.order);
  return { order: { ...order, access_token: decrypt(result.order.access_token, ORDER_TOKEN_CONTEXT) }, replayed: result.replayed };
}

export async function getOrder(orderId: string, token: string, ip: string | null): Promise<Order> {
  await rateLimit(...limits.orderAccess(ip));
  const order = await owned(orderId, token);
  return present((await recheckPayment(order)) ? await owned(orderId, token) : order);
}

/**
 * A buyer looking at an order whose payment is still open may be waiting for
 * tickets they have paid for. Ask Paystack then and there, at most once per
 * interval for each order, instead of leaving them to the tick.
 */
async function recheckPayment(order: OrderRow): Promise<boolean> {
  if (!["pending", "expired", "cancelled"].includes(order.status) || !paystackConfigured()) return false;
  const payment = await db.row<PaymentRow>(sql`
    UPDATE ${T.payments} SET last_checked_at = now()
    WHERE order_id = ${order.id} AND status = 'initialized' AND created_at > now() - interval '48 hours'
      AND coalesce(last_checked_at, created_at) <= now() - make_interval(secs => ${RECHECK_SECONDS})
    RETURNING *`);
  if (!payment) return false;
  try {
    await verifyPayment(payment);
    return true;
  } catch (error) {
    if (!(error instanceof PaystackError)) throw error;
    console.warn("Could not check a payment for a waiting buyer; it will be checked again.", { order_id: order.id });
    return false;
  }
}

export async function cancelOrder(orderId: string, token: string, ip: string | null): Promise<Order> {
  await rateLimit(...limits.orderAccess(ip));
  const order = await owned(orderId, token);
  if (!(await releaseReservation(order.id, "cancelled"))) {
    const now = await owned(orderId, token);
    if (now.status !== "cancelled") throw new AppError(409, "This order can no longer be cancelled.", "order_not_pending");
  }
  return present(await owned(orderId, token));
}

export async function payForOrder(orderId: string, token: string, ip: string | null): Promise<{ authorizationUrl: string | null; order: Order }> {
  await rateLimit(...limits.orderAccess(ip));
  const order = await owned(orderId, token);
  const authorizationUrl = await startPayment(order.id);
  return { authorizationUrl, order: await present(await owned(orderId, token)) };
}

/**
 * Called when the buyer comes back from Paystack. The redirect itself proves
 * nothing (anyone can visit the return URL), so this asks Paystack.
 */
export async function verifyOrder(orderId: string, token: string, ip: string | null): Promise<Order> {
  await rateLimit(...limits.orderAccess(ip));
  const order = await owned(orderId, token);
  const payment = await db.row<PaymentRow>(sql`SELECT * FROM ${T.payments} WHERE order_id = ${order.id}`);
  if (payment) {
    try {
      await verifyPayment(payment);
    } catch (error) {
      if (!(error instanceof PaystackError)) throw error;
      console.warn("Verify on return failed; the webhook or reconciliation will catch up.", { order_id: order.id });
      throw new AppError(503, "We could not confirm your payment yet. Refresh in a minute.", "verification_pending");
    }
  }
  return present(await owned(orderId, token));
}

async function owned(orderId: string, token: string): Promise<OrderRow> {
  const order = UUID_PATTERN.test(orderId) ? await db.row<OrderRow>(sql`SELECT * FROM ${T.orders} WHERE id = ${orderId}`) : null;
  if (!order || typeof token !== "string" || !safeEqual(decrypt(order.access_token, ORDER_TOKEN_CONTEXT), token)) {
    throw notFound("Order not found.");
  }
  return order;
}

async function present(order: OrderRow): Promise<Order> {
  const event = await db.row<EventRow>(sql`SELECT * FROM ${T.events} WHERE id = ${order.event_id}`);
  const items = await db.rows<Order["items"][number]>(sql`
    SELECT i.ticket_type_id, t.name, i.quantity, i.unit_price_kobo
    FROM ${T.order_items} i JOIN ${T.ticket_types} t ON t.id = i.ticket_type_id WHERE i.order_id = ${order.id} ORDER BY i.id`);
  const payment = await db.row<Pick<PaymentRow, "status"> & { has_refund: boolean }>(sql`
    SELECT p.status, EXISTS (SELECT 1 FROM ${T.refunds} r WHERE r.payment_id = p.id) AS has_refund
    FROM ${T.payments} p WHERE p.order_id = ${order.id}`);
  const tickets =
    order.status !== "paid" || event!.status === "cancelled"
      ? []
      : await db.rows<{ id: string; ticket_type: string; status: "valid" | "used" | "void" }>(sql`
          SELECT k.id, t.name AS ticket_type, k.status FROM ${T.tickets} k JOIN ${T.ticket_types} t ON t.id = k.ticket_type_id
          WHERE k.order_id = ${order.id} ORDER BY k.ticket_type_id, k.created_at, k.id`);
  // Shown as QR codes. Only the holder of the order's token sees them.
  const payloads = await payloadsFor(order.event_id, tickets.map((ticket) => ticket.id));

  return {
    id: order.id,
    reference: order.reference,
    // The tick releases holds later; show the hold as expired the moment it lapses.
    status: order.status === "pending" && order.expires_at <= new Date() ? "expired" : order.status,
    buyer_name: order.buyer_name,
    buyer_email: order.buyer_email,
    total_kobo: order.total_kobo,
    currency: order.currency,
    expires_at: order.expires_at.toISOString(),
    created_at: order.created_at.toISOString(),
    event: {
      slug: event!.slug,
      title: event!.title,
      venue_name: event!.venue_name,
      starts_at: event!.starts_at.toISOString(),
      timezone: event!.timezone,
      cancelled: event!.status === "cancelled",
    },
    items,
    payment_status: payment?.status ?? null,
    has_refund: payment?.has_refund ?? false,
    tickets: tickets.map((ticket, i) => ({ ...ticket, qr_payload: ticket.status === "void" ? null : payloads[i] })),
  };
}
