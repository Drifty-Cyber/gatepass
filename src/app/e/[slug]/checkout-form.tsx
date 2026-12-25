"use client";

import { startTransition, useActionState, useMemo, useState } from "react";
import { TicketState } from "@/components/ticket-state";
import { formatPrice } from "@/lib/format";
import type { CheckoutState } from "./actions";

type Ticket = {
  id: number;
  name: string;
  description: string | null;
  price_kobo: number;
  sales_state: "on_sale" | "not_started" | "ended" | "sold_out" | "cancelled";
  remaining: number | null;
  max_per_order: number;
  sales_starts_at: string | null;
};

type Props = {
  action: (prev: CheckoutState, formData: FormData) => Promise<CheckoutState>;
  tickets: Ticket[];
  currency: string;
  timeZone: string;
  canBuy: boolean;
  /** False when the site has no payment keys: paid tickets cannot be checked out. */
  paymentsAvailable: boolean;
};

function newKey(): string {
  return crypto.randomUUID();
}

export function CheckoutForm({ action, tickets, currency, timeZone, canBuy, paymentsAvailable }: Props) {
  const [quantities, setQuantities] = useState<Record<number, number>>({});
  // One key per checkout attempt. Kept across network retries so the server
  // can recognise a repeat, replaced once the server has answered.
  const [idempotencyKey, setIdempotencyKey] = useState(newKey);
  // Controlled so React does not clear what the buyer typed when an attempt fails.
  const [buyer, setBuyer] = useState({ buyer_name: "", buyer_email: "" });

  // Stock the server reported during this visit, newer than the cached page.
  const [knownRemaining, setKnownRemaining] = useState<Record<number, number>>({});

  const [state, formAction, pending] = useActionState(async (prev: CheckoutState, formData: FormData) => {
    const result = await action(prev, formData);
    if (result.status === "error" && !result.keepKey) {
      setIdempotencyKey(newKey());
    }
    if (result.status === "error" && result.shortage) {
      const { ticketTypeId, remaining } = result.shortage;
      setKnownRemaining((known) => ({ ...known, [ticketTypeId]: remaining }));
      setQuantities((q) => ({ ...q, [ticketTypeId]: Math.min(q[ticketTypeId] ?? 0, remaining) }));
    }
    return result;
  }, { status: "idle" } as CheckoutState);

  const visibleTickets = useMemo(
    () =>
      tickets.map((t) => {
        const known = knownRemaining[t.id];
        if (known === undefined) return t;
        return {
          ...t,
          remaining: known,
          max_per_order: Math.min(t.max_per_order, known),
          sales_state: known === 0 && t.sales_state === "on_sale" ? ("sold_out" as const) : t.sales_state,
        };
      }),
    [tickets, knownRemaining],
  );

  const total = useMemo(
    () => tickets.reduce((sum, t) => sum + (quantities[t.id] ?? 0) * t.price_kobo, 0),
    [tickets, quantities],
  );
  const count = Object.values(quantities).reduce((a, b) => a + b, 0);
  const paymentBlocked = !paymentsAvailable && total > 0;
  const errors = state.status === "error" ? state.fieldErrors ?? {} : {};

  // Submitting through onSubmit instead of the form's action prop stops
  // React resetting the form after each attempt, which left the dropdowns
  // showing 0 while the order still counted the earlier choices.
  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    startTransition(() => formAction(formData));
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-6" aria-describedby="checkout-error">
      <input type="hidden" name="idempotency_key" value={idempotencyKey} />

      <section aria-labelledby="tickets-heading" className="flex flex-col gap-3">
        <h2 id="tickets-heading" className="text-xl font-semibold">
          Tickets
        </h2>
        <ul className="flex flex-col divide-y divide-neutral-200 rounded-xl border border-neutral-200 dark:divide-neutral-800 dark:border-neutral-800">
          {visibleTickets.map((ticket) => {
            const buyable = canBuy && ticket.sales_state === "on_sale" && ticket.max_per_order > 0;
            return (
              <li key={ticket.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-4">
                <div className="flex min-w-0 flex-1 flex-col">
                  <span className="font-medium">{ticket.name}</span>
                  {ticket.description && <span className="text-sm text-neutral-500">{ticket.description}</span>}
                  <TicketState ticket={ticket} timeZone={timeZone} />
                </div>
                <div className="flex items-center gap-3">
                  <span className="font-semibold tabular-nums">{formatPrice(ticket.price_kobo, currency)}</span>
                  {buyable && (
                    <>
                      <label htmlFor={`qty_${ticket.id}`} className="sr-only">
                        Number of {ticket.name} tickets
                      </label>
                      <select
                        id={`qty_${ticket.id}`}
                        name={`qty_${ticket.id}`}
                        value={quantities[ticket.id] ?? 0}
                        onChange={(e) => setQuantities((q) => ({ ...q, [ticket.id]: Number(e.target.value) }))}
                        className="h-10 rounded-lg border border-neutral-300 bg-transparent px-2 tabular-nums dark:border-neutral-700"
                      >
                        {Array.from({ length: ticket.max_per_order + 1 }, (_, n) => (
                          <option key={n} value={n} className="text-black">
                            {n}
                          </option>
                        ))}
                      </select>
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
        {errors.items && <p className="text-sm text-red-600 dark:text-red-400">{errors.items}</p>}
      </section>

      {canBuy && (
        <section aria-labelledby="buyer-heading" className="flex flex-col gap-4">
          <h2 id="buyer-heading" className="text-xl font-semibold">
            Your details
          </h2>
          <Field id="buyer_name" label="Full name" autoComplete="name" value={buyer.buyer_name} onChange={(v) => setBuyer((b) => ({ ...b, buyer_name: v }))} error={errors.buyer_name} />
          <Field id="buyer_email" label="Email (tickets are sent here)" type="email" autoComplete="email" value={buyer.buyer_email} onChange={(v) => setBuyer((b) => ({ ...b, buyer_email: v }))} error={errors.buyer_email} />

          {state.status === "error" && (
            <p id="checkout-error" role="alert" className="rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200">
              {state.message}
            </p>
          )}

          {!paymentsAvailable && tickets.some((t) => t.price_kobo > 0) && (
            <p role="status" className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
              Paid tickets are unavailable: online payments are not set up on this site yet. Free tickets can still be claimed.
            </p>
          )}

          <button
            type="submit"
            disabled={pending || count === 0 || paymentBlocked}
            className="h-12 rounded-lg bg-neutral-900 px-6 font-medium text-white transition disabled:cursor-not-allowed disabled:opacity-40 dark:bg-white dark:text-neutral-900"
          >
            {pending
              ? "Holding your tickets..."
              : count === 0
                ? "Choose tickets"
                : paymentBlocked
                  ? "Checkout unavailable"
                  : `Hold ${count} ticket${count > 1 ? "s" : ""} · ${formatPrice(total, currency)}`}
          </button>
          <p className="text-sm text-neutral-500">Tickets are held for 15 minutes while you pay.</p>
        </section>
      )}
    </form>
  );
}

function Field({
  id,
  label,
  type = "text",
  autoComplete,
  value,
  onChange,
  error,
}: {
  id: string;
  label: string;
  type?: string;
  autoComplete: string;
  value: string;
  onChange: (value: string) => void;
  error?: string;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      <input
        id={id}
        name={id}
        type={type}
        required
        maxLength={type === "email" ? 254 : 120}
        autoComplete={autoComplete}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-invalid={Boolean(error)}
        aria-describedby={error ? `${id}-error` : undefined}
        className="h-11 rounded-lg border border-neutral-300 bg-transparent px-3 aria-[invalid=true]:border-red-500 dark:border-neutral-700"
      />
      {error && (
        <p id={`${id}-error`} className="text-sm text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
    </div>
  );
}
