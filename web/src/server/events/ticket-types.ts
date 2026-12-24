import "server-only";
import { z } from "zod";
import type { DashboardEvent } from "@/lib/types";
import { expireReservations } from "@/server/checkout/release";
import { T, transaction, type Tx } from "@/server/db/client";
import type { EventRow, TicketTypeRow } from "@/server/db/rows";
import { identifier, join, sql } from "@/server/db/sql";
import { invalid, notFound } from "@/server/errors";
import { lockEditableEvent, requireRole, rowId } from "@/server/events/access";
import { asTicketType, blankAsNull, instant, prose } from "@/server/events/events";
import { line, parse } from "@/server/validate";

const MAX_TYPES_PER_EVENT = 20;
/** NGN 100 million. */
const MAX_PRICE_KOBO = 10_000_000_000;
const MAX_CAPACITY = 100_000;

type TicketType = NonNullable<DashboardEvent["ticket_types"]>[number];

/** Forms send numbers as digits; nothing else is coerced. */
const whole = (label: string, min: number, max: number) =>
  z.preprocess(
    (v) => (typeof v === "string" && /^\s*\d{1,15}\s*$/.test(v) ? Number(v) : v),
    z
      .number({ error: `Enter ${label} as a whole number.` })
      .int(`Enter ${label} as a whole number.`)
      .min(min, `Use at least ${min} for ${label}.`)
      .max(max, `Use at most ${max} for ${label}.`),
  );

const fields = {
  name: line("a name", 1, 100),
  description: prose("the description", 500).optional(),
  price_kobo: whole("the price", 0, MAX_PRICE_KOBO),
  capacity: whole("the capacity", 1, MAX_CAPACITY),
  per_order_limit: whole("the limit per order", 1, 50).optional(),
  sales_starts_at: blankAsNull(instant("sales start")).optional(),
  sales_ends_at: blankAsNull(instant("sales end")).optional(),
  sort_order: whole("the sort order", 0, 1000).optional(),
};
const creation = z.object(fields);
const changes = z.object(fields).partial();

/** Checks the window that will apply after the write, not just what was sent. */
function checkSalesWindow(event: EventRow, data: z.output<typeof changes>, current?: TicketTypeRow): void {
  const startsAt = data.sales_starts_at === undefined ? current?.sales_starts_at : data.sales_starts_at;
  const endsAt = data.sales_ends_at === undefined ? current?.sales_ends_at : data.sales_ends_at;
  const errors: string[] = [];
  if (startsAt && endsAt && endsAt <= startsAt) errors.push("Sales must end after they start.");
  if (endsAt && endsAt > event.ends_at) errors.push("Sales cannot end after the event ends.");
  if (errors.length > 0) throw invalid({ sales_ends_at: errors });
}

/** Column names come from the schema, never from the caller. sold and reserved are not in it. */
const written = (data: z.output<typeof changes>) =>
  Object.entries(data)
    .filter(([, value]) => value !== undefined)
    .map(([column, value]) => ({ column: identifier(column), value: sql`${value}` }));

/** Scoped to the event, so another event's ticket type does not exist here. */
async function lockType(tx: Tx, eventId: number, typeId: number): Promise<TicketTypeRow> {
  const type = await tx.row<TicketTypeRow>(sql`SELECT * FROM ${T.ticket_types} WHERE id = ${typeId} AND event_id = ${eventId} FOR UPDATE`);
  if (!type) throw notFound();
  return type;
}

export async function addTicketType(token: string, eventId: number, input: unknown): Promise<TicketType> {
  const { session, event: seen } = await requireRole(token, eventId, "manage");

  return transaction(async (tx) => {
    const { event } = await lockEditableEvent(tx, session.user.id, seen.id);
    const data = parse(creation, input);
    checkSalesWindow(event, data);
    const existing = await tx.row<{ count: number }>(sql`SELECT count(*) AS count FROM ${T.ticket_types} WHERE event_id = ${event.id}`);
    if (existing!.count >= MAX_TYPES_PER_EVENT) {
      throw invalid({ name: [`An event can have at most ${MAX_TYPES_PER_EVENT} ticket types.`] });
    }
    const values = written(data);
    const type = await tx.row<TicketTypeRow>(sql`
      INSERT INTO ${T.ticket_types} (event_id, ${join(values.map((v) => v.column))})
      VALUES (${event.id}, ${join(values.map((v) => v.value))}) RETURNING *`);
    return asTicketType(type!);
  });
}

export async function updateTicketType(token: string, eventId: number, typeId: number, input: unknown): Promise<TicketType> {
  const { session, event: seen } = await requireRole(token, eventId, "manage");
  const id = rowId(typeId);
  // Holds that have run out must not keep the capacity up.
  await expireReservations({ eventId: seen.id, ticketTypeId: id, budgetMs: 5000 });

  return transaction(async (tx) => {
    const { event } = await lockEditableEvent(tx, session.user.id, seen.id);
    const current = await lockType(tx, event.id, id);
    const data = parse(changes, input);
    checkSalesWindow(event, data, current);
    // The row lock keeps a purchase from slipping in between this check and the write.
    const committed = current.sold + current.reserved;
    if (data.capacity !== undefined && data.capacity < committed) {
      throw invalid({ capacity: [`Capacity cannot go below the ${committed} tickets already sold or reserved.`] });
    }
    const sets = written(data).map((v) => sql`${v.column} = ${v.value}`);
    const type = await tx.row<TicketTypeRow>(sql`
      UPDATE ${T.ticket_types} SET ${join([...sets, sql`updated_at = now()`])} WHERE id = ${current.id} RETURNING *`);
    return asTicketType(type!);
  });
}

export async function deleteTicketType(token: string, eventId: number, typeId: number): Promise<void> {
  const { session, event: seen } = await requireRole(token, eventId, "manage");
  const id = rowId(typeId);

  await transaction(async (tx) => {
    const { event } = await lockEditableEvent(tx, session.user.id, seen.id);
    const type = await lockType(tx, event.id, id);
    // Lapsed orders hold no stock but still point at the type, so it must stay.
    const ordered = await tx.row(sql`SELECT 1 AS found FROM ${T.order_items} WHERE ticket_type_id = ${type.id} LIMIT 1`);
    if (type.sold + type.reserved > 0 || ordered) {
      throw invalid({ ticket_type: ["Ticket types with sales or reservations cannot be deleted. Set the sales end date instead."] });
    }
    await tx.run(sql`DELETE FROM ${T.ticket_types} WHERE id = ${type.id}`);
  });
}
