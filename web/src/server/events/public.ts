import "server-only";
import { type PublicEvent, type PublicTicketType, SLUG_PATTERN } from "@/lib/types";
import { db, T } from "@/server/db/client";
import { type EventRow, remaining, salesState, type TicketTypeRow } from "@/server/db/rows";
import { sql } from "@/server/db/sql";
import { paystackConfigured } from "@/server/payments/paystack";

/**
 * What anyone on the internet may see: no ids of events or organisers, no sales
 * figures. No rate limit here: callers cache the result.
 */

/** Below this many tickets left, the exact number is shown ("Only 7 left"). */
const LOW_STOCK_THRESHOLD = 20;
const PER_PAGE = 20;

export type PublicEventSummary = Omit<PublicEvent, "ticket_types">;
export type PublicEventList = { data: PublicEventSummary[]; current_page: number; last_page: number; total: number };

type Row = EventRow & { organiser_name: string };

const summary = (event: Row): PublicEventSummary => ({
  slug: event.slug,
  title: event.title,
  description: event.description,
  venue_name: event.venue_name,
  venue_address: event.venue_address,
  starts_at: event.starts_at.toISOString(),
  ends_at: event.ends_at.toISOString(),
  timezone: event.timezone,
  currency: event.currency,
  status: event.status as PublicEvent["status"],
  organiser_name: event.organiser_name,
  payments_available: paystackConfigured(),
});

function ticketType(type: TicketTypeRow, event: Row): PublicTicketType {
  const state = event.status === "cancelled" ? "cancelled" : salesState(type, event.ends_at);
  const left = remaining(type);
  return {
    id: type.id,
    name: type.name,
    description: type.description,
    price_kobo: type.price_kobo,
    sales_state: state,
    remaining: state === "on_sale" && left <= LOW_STOCK_THRESHOLD ? left : null,
    max_per_order: Math.min(type.per_order_limit, left),
    sales_starts_at: type.sales_starts_at?.toISOString() ?? null,
    sales_ends_at: type.sales_ends_at?.toISOString() ?? null,
  };
}

/** Published and cancelled events only; a draft looks like it does not exist. */
export async function publicEvent(slug: string): Promise<PublicEvent | null> {
  if (typeof slug !== "string" || !SLUG_PATTERN.test(slug)) return null;
  const event = await db.row<Row>(sql`
    SELECT e.*, u.name AS organiser_name FROM ${T.events} e JOIN ${T.users} u ON u.id = e.organiser_id
    WHERE e.slug = ${slug} AND e.status IN ('published', 'cancelled')`);
  if (!event) return null;
  const types = await db.rows<TicketTypeRow>(sql`SELECT * FROM ${T.ticket_types} WHERE event_id = ${event.id} ORDER BY sort_order, id`);
  return { ...summary(event), ticket_types: types.map((type) => ticketType(type, event)) };
}

/** Upcoming published events, soonest first. */
export async function listPublicEvents(page: number = 1): Promise<PublicEventList> {
  const current = Number.isSafeInteger(page) && page >= 1 && page <= 1_000_000 ? page : 1;
  const upcoming = sql`e.status = 'published' AND e.ends_at > now()`;
  const { total } = (await db.row<{ total: number }>(sql`SELECT count(*) AS total FROM ${T.events} e WHERE ${upcoming}`))!;
  const events = await db.rows<Row>(sql`
    SELECT e.*, u.name AS organiser_name FROM ${T.events} e JOIN ${T.users} u ON u.id = e.organiser_id
    WHERE ${upcoming} ORDER BY e.starts_at, e.id LIMIT ${PER_PAGE} OFFSET ${(current - 1) * PER_PAGE}`);
  return { data: events.map(summary), current_page: current, last_page: Math.max(1, Math.ceil(total / PER_PAGE)), total };
}
