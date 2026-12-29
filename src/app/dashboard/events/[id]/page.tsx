import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { connection } from "next/server";
import { RefusalNotice } from "@/components/error-notice";
import { formatEventDate, formatPrice } from "@/lib/format";
import type { EventStats } from "@/lib/types";
import { readSession } from "@/lib/session";
import { attempt } from "@/server/errors";
import { getEvent } from "@/server/events/events";
import { eventOrders, eventStats, scanConflicts } from "@/server/events/insights";
import { listInvitations, listStaff } from "@/server/events/staff";
import { addTicketType, cancelEvent, deleteTicketType, inviteStaff, publishEvent, removeStaff, retryRefunds, revokeInvitation } from "./actions";
import { ActionButton, AddTicketTypeForm, InviteForm } from "./forms";
import { realtimeConfig } from "@/server/live/broadcast";
import { LiveStats } from "./live-stats";

export const instant = false;
/** Cancelling refunds buyers after the response: see settleAfterResponse. */
export const maxDuration = 180;

export const metadata: Metadata = {
  title: "Event | Gatepass",
  robots: { index: false, follow: false },
};

export default async function EventDashboardPage({ params, searchParams }: PageProps<"/dashboard/events/[id]">) {
  await connection(); // Once per request: see requireUser.
  const id = Number((await params).id);
  if (!Number.isSafeInteger(id) || id < 1) notFound();
  const { q } = await searchParams;
  const search = typeof q === "string" ? q.slice(0, 100) : "";

  const token = await readSession();
  if (!token) redirect(`/login?next=/dashboard/events/${id}`);

  const eventResult = await attempt(() => getEvent(token, id));
  if (!eventResult.ok) {
    if (eventResult.error.status === 401) redirect(`/login?next=/dashboard/events/${id}`);
    if (eventResult.error.status === 404) notFound();
    return <RefusalNotice error={eventResult.error} />;
  }
  const event = eventResult.data;
  if (event.my_role !== "owner" && event.my_role !== "manager") {
    redirect(`/scan/${id}`);
  }
  const isOwner = event.my_role === "owner";

  const [stats, orders, staff, invitations, conflicts] = await Promise.all([
    attempt(() => eventStats(token, id)),
    attempt(() => eventOrders(token, id, { q: search || undefined })),
    attempt(() => listStaff(token, id)),
    attempt(() => listInvitations(token, id)),
    attempt(() => scanConflicts(token, id)),
  ]);

  const totals = stats.ok ? stats.data.totals : null;
  const currency = event.currency;

  return (
    <>
      <header className="flex flex-col gap-3">
        <Link href="/dashboard" className="text-sm text-neutral-500 underline-offset-4 hover:underline">
          Your events
        </Link>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex flex-col gap-1">
            <h1 className="text-2xl font-semibold tracking-tight">{event.title}</h1>
            <p className="text-sm text-neutral-500">
              {formatEventDate(event.starts_at, event.timezone)} · {event.venue_name} · <span className="font-medium">{event.status}</span>
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {event.status === "published" && (
              <Link href={`/e/${event.slug}`} className="flex h-9 items-center rounded-lg border border-neutral-300 px-3 text-sm font-medium dark:border-neutral-700">
                View public page
              </Link>
            )}
            {event.status === "draft" && <ActionButton action={publishEvent.bind(null, id)} label="Publish" tone="primary" />}
            {isOwner && event.status !== "cancelled" && (
              <ActionButton
                action={cancelEvent.bind(null, id)}
                label="Cancel event"
                tone="danger"
                confirm={cancelWarning(totals, currency)}
              />
            )}
          </div>
        </div>
      </header>

      {totals && (
        <>
          <LiveStats eventId={id} instant={realtimeConfig() !== null} initial={{ admitted: totals.admitted, sold: totals.sold }} capacity={totals.capacity} />
          <section aria-label="Sales summary" className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <MiniStat label="Revenue" value={totals.revenue_kobo === 0 ? "₦0" : formatPrice(totals.revenue_kobo, currency)} />
            <MiniStat label="Paid orders" value={String(totals.orders_paid)} />
            <MiniStat label="Held now" value={String(totals.reserved)} />
            <MiniStat label="Double entries" value={String(totals.scan_conflicts)} warn={totals.scan_conflicts > 0} />
          </section>
        </>
      )}

      {totals && (event.status === "cancelled" || totals.refunds_failed > 0) && (
        <Section title="Refunds">
          <p className="text-sm">
            {totals.refunds - totals.refunds_waiting} refunded, {totals.refunds_waiting + (event.status === "cancelled" ? totals.orders_paid : 0)} on the way, {totals.refunds_failed} failed.
          </p>
          {totals.refunds_failed > 0 && (
            <p className="text-sm text-red-700 dark:text-red-300">
              Paystack could not send some refunds. This usually means your Paystack balance is too low: refunds are paid from it. Top it up, then try again.
            </p>
          )}
          {isOwner && (totals.refunds_failed > 0 || (event.status === "cancelled" && totals.orders_paid > 0)) && (
            <div>
              <ActionButton action={retryRefunds.bind(null, id)} label="Try refunds again" />
            </div>
          )}
        </Section>
      )}

      <Section title="Ticket types">
        {event.ticket_types && event.ticket_types.length > 0 ? (
          <Table head={["Name", "Price", "Sold", "Held", "Capacity", ""]}>
            {event.ticket_types.map((t) => (
              <tr key={t.id}>
                <Td>{t.name}</Td>
                <Td>{formatPrice(t.price_kobo, currency)}</Td>
                <Td>{t.sold}</Td>
                <Td>{t.reserved}</Td>
                <Td>{t.capacity}</Td>
                <Td>
                  {t.sold + t.reserved === 0 && event.status !== "cancelled" && (
                    <ActionButton action={deleteTicketType.bind(null, id, t.id)} label="Delete" tone="danger" confirm={`Delete ${t.name}?`} />
                  )}
                </Td>
              </tr>
            ))}
          </Table>
        ) : (
          <p className="text-sm text-neutral-500">No ticket types yet. Add at least one before publishing.</p>
        )}
        {event.status !== "cancelled" && <AddTicketTypeForm action={addTicketType.bind(null, id)} />}
      </Section>

      <Section title="Orders">
        <form className="flex gap-2" role="search">
          <label htmlFor="q" className="sr-only">
            Search orders
          </label>
          <input
            id="q"
            name="q"
            defaultValue={search}
            maxLength={100}
            placeholder="Search by reference, name or email"
            className="h-10 min-w-0 flex-1 rounded-lg border border-neutral-300 bg-transparent px-3 text-sm dark:border-neutral-700"
          />
          <button type="submit" className="h-10 rounded-lg border border-neutral-300 px-4 text-sm font-medium dark:border-neutral-700">
            Search
          </button>
        </form>
        {orders.ok && orders.data.data.length > 0 ? (
          <Table head={["Reference", "Buyer", "Tickets", "Total", "Status"]}>
            {orders.data.data.map((o) => (
              <tr key={o.id}>
                <Td mono>{o.reference}</Td>
                <Td>
                  <span className="block">{o.buyer_name}</span>
                  <span className="block text-xs text-neutral-500">{o.buyer_email}</span>
                </Td>
                <Td>{o.tickets}</Td>
                <Td>{formatPrice(o.total_kobo, currency)}</Td>
                <Td>{o.status.replace("_", " ")}</Td>
              </tr>
            ))}
          </Table>
        ) : (
          <p className="text-sm text-neutral-500">{search ? "No orders match that search." : "No orders yet."}</p>
        )}
        {orders.ok && orders.data.meta.total > orders.data.data.length && (
          <p className="text-xs text-neutral-500">Showing the latest {orders.data.data.length} of {orders.data.meta.total}.</p>
        )}
      </Section>

      {conflicts.ok && conflicts.data.length > 0 && (
        <Section title="Double entries">
          <p className="text-sm text-neutral-500">These tickets were admitted twice while a scanner was offline.</p>
          <Table head={["Ticket", "Holder", "First in", "Second in"]}>
            {conflicts.data.map((c, i) => (
              <tr key={`${c.ticket_id}-${i}`}>
                <Td>
                  {c.ticket_type} <span className="font-mono text-xs text-neutral-500">{c.order_reference}</span>
                </Td>
                <Td>{c.holder}</Td>
                <Td>
                  {c.first_admitted_by} {c.first_admitted_at && <Time iso={c.first_admitted_at} tz={event.timezone} />}
                </Td>
                <Td>
                  {c.second_admitted_by} {c.second_admitted_at && <Time iso={c.second_admitted_at} tz={event.timezone} />}
                </Td>
              </tr>
            ))}
          </Table>
        </Section>
      )}

      <Section title="Staff">
        {staff.ok && staff.data.length > 0 ? (
          <Table head={["Name", "Email", "Role", ""]}>
            {staff.data.map((s) => (
              <tr key={s.user_id}>
                <Td>{s.name}</Td>
                <Td>{s.email}</Td>
                <Td>{s.role}</Td>
                <Td>
                  {isOwner && (
                    <ActionButton action={removeStaff.bind(null, id, s.user_id)} label="Remove" tone="danger" confirm={`Remove ${s.name}? Their scanners stop working immediately.`} />
                  )}
                </Td>
              </tr>
            ))}
          </Table>
        ) : (
          <p className="text-sm text-neutral-500">No staff yet.</p>
        )}
        {invitations.ok && invitations.data.length > 0 && (
          <ul className="flex flex-col gap-2 text-sm">
            {invitations.data.map((inv) => (
              <li key={inv.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed border-neutral-300 px-3 py-2 dark:border-neutral-700">
                <span>
                  {inv.email} · {inv.role} · invited, waiting
                </span>
                {isOwner && <ActionButton action={revokeInvitation.bind(null, id, inv.id)} label="Revoke" />}
              </li>
            ))}
          </ul>
        )}
        {isOwner && event.status !== "cancelled" && <InviteForm action={inviteStaff.bind(null, id)} />}
      </Section>
    </>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-lg font-semibold">{title}</h2>
      {children}
    </section>
  );
}

function MiniStat({ label, value, warn }: { label: string; value: string; warn?: boolean }) {
  return (
    <div className={`flex flex-col gap-0.5 rounded-xl border p-3 ${warn ? "border-amber-400" : "border-neutral-200 dark:border-neutral-800"}`}>
      <span className="text-xs text-neutral-500">{label}</span>
      <span className="text-lg font-semibold tabular-nums">{value}</span>
    </div>
  );
}

function Table({ head, children }: { head: string[]; children: React.ReactNode }) {
  return (
    <div className="overflow-x-auto rounded-xl border border-neutral-200 dark:border-neutral-800">
      <table className="w-full min-w-[32rem] text-left text-sm">
        <thead className="bg-neutral-50 text-xs text-neutral-500 dark:bg-neutral-900">
          <tr>
            {head.map((h, i) => (
              <th key={`${h}-${i}`} scope="col" className="px-3 py-2 font-medium">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-neutral-200 dark:divide-neutral-800">{children}</tbody>
      </table>
    </div>
  );
}

function Td({ children, mono }: { children?: React.ReactNode; mono?: boolean }) {
  return <td className={`px-3 py-2 align-top ${mono ? "font-mono text-xs" : ""}`}>{children}</td>;
}

function Time({ iso, tz }: { iso: string; tz: string }) {
  return (
    <span className="text-xs text-neutral-500">
      {new Intl.DateTimeFormat("en-NG", { hour: "2-digit", minute: "2-digit", timeZone: tz }).format(new Date(iso))}
    </span>
  );
}

function cancelWarning(totals: EventStats["totals"] | null, currency: string): string {
  const refund =
    totals === null
      ? "Everyone who paid is refunded in full."
      : totals.revenue_kobo > 0
        ? `${formatPrice(totals.revenue_kobo, currency)} is refunded to buyers from your Paystack balance.`
        : "";
  return ["Cancel this event?", "Ticket sales stop, all tickets stop working and everyone with a ticket is emailed.", refund, "This cannot be undone."].filter(Boolean).join(" ");
}
