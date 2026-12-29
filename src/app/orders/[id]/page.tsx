import type { Metadata } from "next";
import Link from "next/link";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { RefusalNotice } from "@/components/error-notice";
import { TicketQr } from "@/components/ticket-qr";
import { formatEventDate, formatPrice } from "@/lib/format";
import { readOrderToken } from "@/lib/order-cookie";
import type { Order } from "@/lib/types";
import { getOrder } from "@/server/checkout/orders";
import { attempt } from "@/server/errors";
import { clientIp } from "@/server/http/client-ip";
import { cancelHold, payForOrder } from "./actions";
import { CancelHoldButton, CheckAgain, HoldCountdown, PayButton } from "./hold-controls";

// Reads the buyer's cookie, so it may block. Orders that are not theirs show the
// not-found page (with status 200, for the reason given on the event page).
export const instant = false;

export const metadata: Metadata = {
  title: "Your order | Gatepass",
  robots: { index: false, follow: false },
};

export default async function OrderPage({ params, searchParams }: PageProps<"/orders/[id]">) {
  await connection(); // Once per request: see requireUser.
  const { id } = await params;
  const { payment } = await searchParams;
  const token = await readOrderToken(id);
  if (!token) notFound();

  const ip = clientIp(await headers());
  const result = await attempt(() => getOrder(id, token, ip));
  if (!result.ok) {
    if (result.error.status === 404) notFound();
    return (
      <main className="mx-auto w-full max-w-2xl flex-1 px-4 py-10 sm:py-16">
        <RefusalNotice error={result.error} />
      </main>
    );
  }
  const order = result.data;

  const checking = payment === "checking" && (order.status === "pending" || order.status === "expired") && order.payment_status === "initialized";

  return (
    <main className="mx-auto w-full max-w-2xl flex-1 px-4 py-10 sm:py-16">
      <div className="flex flex-col gap-8">
        <header className="flex flex-col gap-2">
          <p className="font-mono text-sm text-neutral-500">{order.reference}</p>
          <h1 className="text-3xl font-semibold tracking-tight">{headline(order)}</h1>
          <p className="text-neutral-600 dark:text-neutral-400">
            <Link href={`/e/${order.event.slug}`} className="underline underline-offset-4">
              {order.event.title}
            </Link>
            {" · "}
            {formatEventDate(order.event.starts_at, order.event.timezone)}
          </p>
        </header>

        {checking && (
          <Notice tone="info">
            We are still confirming your payment with Paystack. This page checks by itself for a few minutes
            and will show your tickets once it clears. You will not be charged twice.
            <CheckAgain />
          </Notice>
        )}

        {order.event.cancelled && ["pending", "expired", "cancelled"].includes(order.status) && (
          <Notice tone="info">The organiser has cancelled this event, so its tickets can no longer be bought or used. You do not owe anything.</Notice>
        )}
        {order.event.cancelled && order.status === "paid" && (
          <Notice tone="warn">
            The organiser has cancelled this event, so your tickets can no longer be used.
            {order.total_kobo > 0 && " We are starting a full refund to your original payment method."}
          </Notice>
        )}

        {order.status === "pending" && !order.event.cancelled && (
          <section className="flex flex-col gap-4 rounded-xl border border-amber-300 bg-amber-50 px-4 py-4 text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100">
            <p className="text-lg font-medium">
              Held for <HoldCountdown expiresAt={order.expires_at} />
            </p>
            <PayButton
              label={order.total_kobo === 0 ? "Get free tickets" : `Pay ${formatPrice(order.total_kobo, order.currency)} with Paystack`}
              action={payForOrder.bind(null, order.id)}
            />
          </section>
        )}

        {order.status === "refund_pending" && (
          <Notice tone="warn">
            {order.event.cancelled ? "The organiser has cancelled this event." : "Your payment arrived after these tickets sold out."} We have started a full refund
            to your original payment method; Paystack usually completes it within a few working days.
          </Notice>
        )}
        {order.status === "refunded" && <Notice tone="info">Your payment has been refunded in full.</Notice>}
        {order.status === "needs_review" && order.has_refund && (
          <Notice tone="warn">
            Your refund has not gone through yet. The organiser can see this and can send it again. Your order reference is {order.reference}.
          </Notice>
        )}
        {order.status === "needs_review" && !order.has_refund && (
          <Notice tone="warn">
            Your payment did not match this order, so no tickets were issued yet. Our team has been alerted and will
            contact you at {order.buyer_email}.
          </Notice>
        )}

        {order.status === "paid" && !order.event.cancelled && (
          <section aria-labelledby="tickets-heading" className="flex flex-col gap-3">
            <h2 id="tickets-heading" className="text-xl font-semibold">
              Your tickets
            </h2>
            <ul className="grid gap-3 sm:grid-cols-2">
              {order.tickets.map((ticket, index) => (
                <li key={ticket.id} className="flex flex-col items-center gap-2 rounded-xl border border-neutral-200 px-4 py-4 text-center dark:border-neutral-800">
                  {ticket.qr_payload && ticket.status === "valid" && (
                    <TicketQr payload={ticket.qr_payload} label={`QR code for ticket ${index + 1}, ${ticket.ticket_type}`} />
                  )}
                  <span className="text-sm text-neutral-500">Ticket {index + 1}</span>
                  <span className="font-medium">{ticket.ticket_type}</span>
                  {ticket.status === "used" && <span className="text-sm font-medium text-neutral-500">Used</span>}
                  <span className="font-mono text-xs text-neutral-500">{ticket.id.slice(-8)}</span>
                </li>
              ))}
            </ul>
            <p className="text-sm text-neutral-500">
              Show these at the gate. Each code admits one person once, so do not share screenshots. The link in the email
              sent to {order.buyer_email} brings you back here.
            </p>
          </section>
        )}

        <section aria-labelledby="summary-heading" className="flex flex-col gap-3">
          <h2 id="summary-heading" className="text-xl font-semibold">
            Order summary
          </h2>
          <ul className="flex flex-col divide-y divide-neutral-200 rounded-xl border border-neutral-200 dark:divide-neutral-800 dark:border-neutral-800">
            {order.items.map((item) => (
              <li key={item.ticket_type_id} className="flex items-center justify-between gap-3 px-4 py-3">
                <span>
                  {item.quantity} × {item.name}
                </span>
                <span className="tabular-nums">{formatPrice(item.unit_price_kobo * item.quantity, order.currency)}</span>
              </li>
            ))}
            <li className="flex items-center justify-between gap-3 px-4 py-3 font-semibold">
              <span>Total</span>
              <span className="tabular-nums">{formatPrice(order.total_kobo, order.currency)}</span>
            </li>
          </ul>
          <p className="text-sm text-neutral-500">
            For {order.buyer_name} ({order.buyer_email})
          </p>
        </section>

        {order.status === "pending" && <CancelHoldButton action={cancelHold.bind(null, order.id)} />}
      </div>
    </main>
  );
}

function Notice({ tone, children }: { tone: "info" | "warn"; children: React.ReactNode }) {
  const styles =
    tone === "warn"
      ? "border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100"
      : "border-sky-300 bg-sky-50 text-sky-900 dark:border-sky-900 dark:bg-sky-950 dark:text-sky-100";

  return (
    <p role="status" className={`rounded-xl border px-4 py-3 text-sm ${styles}`}>
      {children}
    </p>
  );
}

function headline(order: Order): string {
  if (order.event.cancelled && ["pending", "paid", "expired", "cancelled"].includes(order.status)) return "This event was cancelled";
  switch (order.status) {
    case "pending":
      return "Your tickets are on hold";
    case "paid":
      return "You're going!";
    case "expired":
      return "This hold has expired";
    case "cancelled":
      return "You released these tickets";
    case "failed":
      return "Payment failed";
    case "refund_pending":
      return "We are refunding you";
    case "refunded":
      return "This order was refunded";
    case "needs_review":
      return order.has_refund ? "Your refund needs attention" : "We are checking your payment";
  }
}
