import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getPublicEvent, type PublicEvent, type PublicTicketType } from "@/lib/api";
import { formatEventDate, formatPrice, formatTime } from "@/lib/format";

// The event lookup runs before the response starts, so unknown and draft
// events return a real 404 status. Streaming it inside <Suspense> would send
// a 200 with a not-found body. The lookup is cached, so blocking is cheap.
export const instant = false;

export async function generateMetadata({ params }: PageProps<"/e/[slug]">): Promise<Metadata> {
  const { slug } = await params;
  const event = await getPublicEvent(slug);

  return event
    ? { title: `${event.title} | Gatepass`, description: `${event.venue_name}, hosted by ${event.organiser_name}` }
    : { title: "Event not found | Gatepass" };
}

export default function EventPage({ params }: PageProps<"/e/[slug]">) {
  return (
    <main className="mx-auto w-full max-w-3xl flex-1 px-4 py-10 sm:py-16">
      <EventDetails params={params} />
    </main>
  );
}

async function EventDetails({ params }: Pick<PageProps<"/e/[slug]">, "params">) {
  const { slug } = await params;
  const event = await getPublicEvent(slug);

  if (!event) {
    notFound();
  }

  return (
    <article className="flex flex-col gap-8">
      {event.status === "cancelled" && (
        <p role="status" className="rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200">
          This event has been cancelled.
        </p>
      )}

      <header className="flex flex-col gap-3">
        <p className="text-sm text-neutral-500">Hosted by {event.organiser_name}</p>
        <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">{event.title}</h1>
        <dl className="grid gap-1 text-neutral-700 dark:text-neutral-300">
          <div>
            <dt className="sr-only">When</dt>
            <dd>
              {formatEventDate(event.starts_at, event.timezone)} to {formatTime(event.ends_at, event.timezone)}
            </dd>
          </div>
          <div>
            <dt className="sr-only">Where</dt>
            <dd>
              {event.venue_name}
              {event.venue_address ? `, ${event.venue_address}` : ""}
            </dd>
          </div>
        </dl>
      </header>

      {event.description && (
        <section className="whitespace-pre-line leading-relaxed text-neutral-700 dark:text-neutral-300">
          {event.description}
        </section>
      )}

      <TicketList event={event} />
    </article>
  );
}

function TicketList({ event }: { event: PublicEvent }) {
  return (
    <section aria-labelledby="tickets-heading" className="flex flex-col gap-3">
      <h2 id="tickets-heading" className="text-xl font-semibold">
        Tickets
      </h2>
      <ul className="flex flex-col divide-y divide-neutral-200 rounded-xl border border-neutral-200 dark:divide-neutral-800 dark:border-neutral-800">
        {event.ticket_types.map((ticket) => (
          <li key={ticket.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-4">
            <div className="flex min-w-0 flex-col">
              <span className="font-medium">{ticket.name}</span>
              {ticket.description && <span className="text-sm text-neutral-500">{ticket.description}</span>}
              <TicketState ticket={ticket} timeZone={event.timezone} />
            </div>
            <span className="font-semibold tabular-nums">{formatPrice(ticket.price_kobo, event.currency)}</span>
          </li>
        ))}
      </ul>
      <p className="text-sm text-neutral-500">Checkout opens in the next milestone.</p>
    </section>
  );
}

function TicketState({ ticket, timeZone }: { ticket: PublicTicketType; timeZone: string }) {
  switch (ticket.sales_state) {
    case "on_sale":
      return ticket.remaining !== null ? (
        <span className="text-sm text-amber-700 dark:text-amber-400">Only {ticket.remaining} left</span>
      ) : null;
    case "sold_out":
      return <span className="text-sm text-neutral-500">Sold out</span>;
    case "not_started":
      return (
        <span className="text-sm text-neutral-500">
          On sale {ticket.sales_starts_at ? formatEventDate(ticket.sales_starts_at, timeZone) : "soon"}
        </span>
      );
    case "ended":
      return <span className="text-sm text-neutral-500">Sales ended</span>;
    case "cancelled":
      return <span className="text-sm text-neutral-500">Unavailable</span>;
  }
}
