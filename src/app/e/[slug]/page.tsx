import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { formatEventDate, formatTime } from "@/lib/format";
import { getPublicEvent } from "@/lib/public-event";
import { reserveTickets } from "./actions";
import { CheckoutForm } from "./checkout-form";

// The page may block while it looks up the event; the lookup is cached. Next has
// already sent the empty shell by then, so unknown and draft events show the
// not-found page with "noindex" but status 200 (see "Status codes" in its docs).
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

      <CheckoutForm
        action={reserveTickets.bind(null, event.slug)}
        tickets={event.ticket_types}
        currency={event.currency}
        timeZone={event.timezone}
        canBuy={event.status === "published"}
        paymentsAvailable={event.payments_available !== false}
      />
    </article>
  );
}
