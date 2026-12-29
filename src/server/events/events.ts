import "server-only";
import { z } from "zod";
import type { DashboardEvent } from "@/lib/types";
import { lapsedQuantity } from "@/server/checkout/release";
import { requireUser, requireVerified } from "@/server/auth/sessions";
import { randomString } from "@/server/crypto";
import { db, type Db, T, transaction } from "@/server/db/client";
import { type EventRole, type EventRow, remaining, type TicketTypeRow } from "@/server/db/rows";
import { identifier, join, sql } from "@/server/db/sql";
import { AppError, forbidden, invalid } from "@/server/errors";
import { lockEditableEvent, lockEvent, requireRole } from "@/server/events/access";
import { settleAfterResponse } from "@/server/events/cancellation";
import { enqueue } from "@/server/jobs/queue";
import { limits, rateLimit } from "@/server/rate-limit";
import { line, parse } from "@/server/validate";

const PER_PAGE = 20;

/** A page number from a URL; anything odd means the first page. */
export function pageNumber(value: unknown): number {
  const page = Number(value);
  return Number.isSafeInteger(page) && page >= 1 && page <= 1_000_000 ? page : 1;
}

/** An exact instant: without an offset the server would have to guess the zone. */
export const instant = (label: string) =>
  z.iso
    .datetime({ offset: true, error: `Enter a valid ${label}.` })
    .transform((v) => new Date(v))
    .refine((v) => v.getUTCFullYear() >= 1970 && v.getUTCFullYear() <= 9999, `Enter a valid ${label}.`);

/** Free text that may run over several lines. Blank means none. */
export const prose = (label: string, max: number) =>
  z
    .string({ error: `Enter ${label} as text.` })
    .trim()
    .max(max, `Use at most ${max} characters for ${label}.`)
    // Postgres cannot store a zero byte, and the rest have no place in text.
    .refine((v) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v), `Remove special characters from ${label}.`)
    .nullable()
    .transform((v) => v || null);

function isTimeZone(value: string): boolean {
  if (!/^[A-Za-z]+(\/[A-Za-z0-9_+-]+)*$/.test(value)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** Forms send an empty string for a field left blank. */
export const blankAsNull = <S extends z.ZodType>(schema: S) =>
  z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? null : v), schema.nullable());

const address = blankAsNull(line("the venue address", 1, 255));

const fields = {
  title: line("a title", 3, 150),
  description: prose("the description", 5000),
  venue_name: line("the venue name", 1, 150),
  venue_address: address,
  starts_at: instant("start time").refine((v) => v > new Date(), "The start time must be in the future."),
  ends_at: instant("end time"),
  timezone: z.string({ error: "Choose a timezone." }).max(64, "Choose a timezone.").refine(isTimeZone, "Choose a valid timezone."),
};

const creation = z.object({ ...fields, description: fields.description.optional(), venue_address: fields.venue_address.optional() });
const changes = z.object(fields).partial();

function requireEndAfterStart(startsAt: Date, endsAt: Date): void {
  if (endsAt <= startsAt) throw invalid({ ends_at: ["The end time must be after the start time."] });
}

/** For showing, not for deciding what may be sold: `reserved` leaves out holds that have run out. */
export async function ticketTypesOf(on: Db, eventId: number): Promise<TicketTypeRow[]> {
  const types = await on.rows<TicketTypeRow & { lapsed: number }>(sql`
    SELECT t.*, ${lapsedQuantity(sql`t.id`)} AS lapsed FROM ${T.ticket_types} t WHERE t.event_id = ${eventId} ORDER BY t.sort_order, t.id`);
  return types.map(({ lapsed, ...type }) => ({ ...type, reserved: Math.max(0, type.reserved - lapsed) }));
}

export const asTicketType = (type: TicketTypeRow): NonNullable<DashboardEvent["ticket_types"]>[number] => ({
  id: type.id,
  name: type.name,
  price_kobo: type.price_kobo,
  capacity: type.capacity,
  sold: type.sold,
  reserved: type.reserved,
  remaining: remaining(type),
  per_order_limit: type.per_order_limit,
});

const asEvent = (event: EventRow, role: EventRole, types?: TicketTypeRow[]): DashboardEvent => ({
  id: event.id,
  slug: event.slug,
  title: event.title,
  description: event.description,
  venue_name: event.venue_name,
  venue_address: event.venue_address,
  starts_at: event.starts_at.toISOString(),
  ends_at: event.ends_at.toISOString(),
  timezone: event.timezone,
  currency: event.currency,
  status: event.status,
  my_role: role,
  ...(types ? { ticket_types: types.map(asTicketType) } : {}),
});

export async function listEvents(
  token: string,
  page?: unknown,
): Promise<{ data: DashboardEvent[]; meta: { total: number; page: number; per_page: number } }> {
  const { user } = await requireUser(token);
  const current = pageNumber(page);
  const mine = sql`FROM ${T.events} e LEFT JOIN ${T.event_staff} s ON s.event_id = e.id AND s.user_id = ${user.id}
    WHERE e.organiser_id = ${user.id} OR s.id IS NOT NULL`;
  const count = await db.row<{ total: number }>(sql`SELECT count(*) AS total ${mine}`);
  const rows = await db.rows<EventRow & { my_role: EventRole }>(sql`
    SELECT e.*, CASE WHEN e.organiser_id = ${user.id} THEN 'owner' ELSE s.role END AS my_role ${mine}
    ORDER BY e.starts_at DESC, e.id DESC LIMIT ${PER_PAGE} OFFSET ${(current - 1) * PER_PAGE}`);
  return { data: rows.map((row) => asEvent(row, row.my_role)), meta: { total: count!.total, page: current, per_page: PER_PAGE } };
}

export async function getEvent(token: string, id: number): Promise<DashboardEvent> {
  const { event, role } = await requireRole(token, id, "staff");
  return asEvent(event, role, await ticketTypesOf(db, event.id));
}

/** A readable slug with a random suffix, so draft URLs cannot be guessed from a title. */
function slugFor(title: string): string {
  const base = title
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replaceAll("@", "-at-")
    .replaceAll("_", "-")
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/[\s-]+/g, "-")
    .replace(/^-/, "")
    .slice(0, 60)
    .replace(/-$/, "");
  return `${base || "event"}-${randomString(6, "abcdefghijklmnopqrstuvwxyz0123456789")}`;
}

export async function createEvent(token: string, input: unknown): Promise<DashboardEvent> {
  const { user } = await requireUser(token);
  requireVerified(user);
  await rateLimit(...limits.createEvent(user.id));
  const data = parse(creation, input);
  requireEndAfterStart(data.starts_at, data.ends_at);

  for (let tries = 0; tries < 5; tries++) {
    const event = await db.row<EventRow>(sql`
      INSERT INTO ${T.events} (organiser_id, slug, title, description, venue_name, venue_address, starts_at, ends_at, timezone)
      VALUES (${user.id}, ${slugFor(data.title)}, ${data.title}, ${data.description ?? null}, ${data.venue_name},
              ${data.venue_address ?? null}, ${data.starts_at}, ${data.ends_at}, ${data.timezone})
      ON CONFLICT (slug) DO NOTHING RETURNING *`);
    if (event) return asEvent(event, "owner", []);
  }
  throw new Error("Could not generate a unique event slug.");
}

export async function updateEvent(token: string, id: number, input: unknown): Promise<DashboardEvent> {
  const { session, event: seen } = await requireRole(token, id, "manage");

  return transaction(async (tx) => {
    const { event, role } = await lockEditableEvent(tx, session.user.id, seen.id);
    const data = parse(changes, input);
    requireEndAfterStart(data.starts_at ?? event.starts_at, data.ends_at ?? event.ends_at);

    // Keys come from the schema above, never from the caller.
    const sets = Object.entries(data)
      .filter(([, value]) => value !== undefined)
      .map(([column, value]) => sql`${identifier(column)} = ${value}`);
    const updated = await tx.row<EventRow>(sql`
      UPDATE ${T.events} SET ${join([...sets, sql`updated_at = now()`])} WHERE id = ${event.id} RETURNING *`);
    return asEvent(updated!, role, await ticketTypesOf(tx, event.id));
  });
}

export async function deleteEvent(token: string, id: number): Promise<void> {
  const { session, event: seen } = await requireRole(token, id, "owner");

  await transaction(async (tx) => {
    const { event } = await lockEvent(tx, session.user.id, seen.id, "owner");
    // Locked so a checkout cannot take stock between this check and the delete.
    const types = await tx.rows<TicketTypeRow>(sql`SELECT * FROM ${T.ticket_types} WHERE event_id = ${event.id} ORDER BY id FOR UPDATE`);
    if (event.status !== "draft" || types.some((type) => type.sold > 0 || type.reserved > 0)) {
      throw forbidden("Only draft events with no sales can be deleted. Cancel the event instead.");
    }
    if (await tx.row(sql`SELECT 1 AS found FROM ${T.orders} WHERE event_id = ${event.id} LIMIT 1`)) {
      throw forbidden("Events with order records cannot be deleted. Cancel the event instead.");
    }
    await tx.run(sql`DELETE FROM ${T.events} WHERE id = ${event.id}`);
  });
}

export async function publishEvent(token: string, id: number): Promise<DashboardEvent> {
  const { session, event: seen } = await requireRole(token, id, "manage");

  return transaction(async (tx) => {
    const { event, role } = await lockEditableEvent(tx, session.user.id, seen.id);
    if (event.status !== "draft") throw invalid({ status: ["Only draft events can be published."] });
    if (event.starts_at <= new Date()) throw invalid({ starts_at: ["Events that have already started cannot be published."] });
    const types = await ticketTypesOf(tx, event.id);
    if (types.length === 0) throw invalid({ ticket_types: ["Add at least one ticket type before publishing."] });

    const published = await tx.row<EventRow>(sql`
      UPDATE ${T.events} SET status = 'published', published_at = now(), updated_at = now() WHERE id = ${event.id} RETURNING *`);
    return asEvent(published!, role, types);
  });
}

/**
 * Stops sales at once. The job that voids tickets, refunds and emails buyers
 * commits with the cancellation, so a crash right after cannot lose it.
 */
export async function cancelEvent(token: string, id: number): Promise<DashboardEvent> {
  const { session, event: seen } = await requireRole(token, id, "owner");

  const result = await transaction(async (tx) => {
    const { event, role } = await lockEvent(tx, session.user.id, seen.id, "owner");
    if (event.status === "cancelled") throw new AppError(403, "This event is already cancelled.");
    const cancelled = await tx.row<EventRow>(sql`
      UPDATE ${T.events} SET status = 'cancelled', cancelled_at = now(), updated_at = now() WHERE id = ${event.id} RETURNING *`);
    await enqueue(tx, "event.cancelled", { event_id: event.id }, `event.cancelled:${event.id}`);
    return asEvent(cancelled!, role, await ticketTypesOf(tx, event.id));
  });
  settleAfterResponse(result.id);
  return result;
}
