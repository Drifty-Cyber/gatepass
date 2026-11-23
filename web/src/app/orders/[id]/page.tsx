import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getOrder, type Order } from "@/lib/api";
import { formatEventDate, formatPrice } from "@/lib/format";
import { readOrderToken } from "@/lib/order-cookie";
import { cancelHold } from "./actions";
import { CancelHoldButton, HoldCountdown } from "./hold-controls";

// Reads the buyer's cookie and must 404 for orders that are not theirs, so
// the lookup runs before streaming starts (same reasoning as the event page).
export const instant = false;

export const metadata: Metadata = {
  title: "Your order | Gatepass",
  robots: { index: false, follow: false },
};

export default async function OrderPage({ params }: PageProps<"/orders/[id]">) {
  const { id } = await params;
  const token = await readOrderToken(id);
  const order = token ? await getOrder(id, token) : null;

  if (!order) {
    notFound();
  }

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

        {order.status === "pending" && (
          <section className="flex flex-col gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-4 text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100">
            <p className="text-lg font-medium">
              Held for <HoldCountdown expiresAt={order.expires_at} />
            </p>
            <p className="text-sm">
              Payment with Paystack arrives in the next milestone. Until then your tickets are held, and released
              automatically when the timer runs out.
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

function headline(order: Order): string {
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
    case "refunded":
      return "This order was refunded";
  }
}
