import "server-only";
import { requireUser, type Session } from "@/server/auth/sessions";
import { db, type Db, T, type Tx } from "@/server/db/client";
import type { EventRole, EventRow, StaffRole } from "@/server/db/rows";
import { sql } from "@/server/db/sql";
import { forbidden, notFound } from "@/server/errors";

export type Level = "staff" | "manage" | "owner";

const ALLOWED: Record<Level, readonly EventRole[]> = {
  staff: ["owner", "manager", "scanner"],
  manage: ["owner", "manager"],
  owner: ["owner"],
};

/** A row id from a caller. Anything that cannot be one is simply not found. */
export function rowId(value: unknown): number {
  const number = typeof value === "number" ? value : typeof value === "string" && /^\d{1,15}$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(number) || number < 1) throw notFound();
  return number;
}

/** People with no role get a 404, so sequential ids do not reveal which events exist. */
async function roleOn(on: Db, event: EventRow | null, userId: number, level: Level): Promise<{ event: EventRow; role: EventRole }> {
  if (!event) throw notFound();
  const role: EventRole | undefined =
    event.organiser_id === userId
      ? "owner"
      : (await on.row<{ role: StaffRole }>(sql`SELECT role FROM ${T.event_staff} WHERE event_id = ${event.id} AND user_id = ${userId}`))?.role;
  if (!role) throw notFound();
  if (!ALLOWED[level].includes(role)) throw forbidden();
  return { event, role };
}

/**
 * The caller's session and role on an event. Signing in always reads through
 * the pool, so call this before opening a transaction; inside one, use
 * lockEvent with the user id from here.
 */
export async function requireRole(
  token: unknown,
  eventId: unknown,
  level: Level,
  options: { on?: Db } = {},
): Promise<{ session: Session; event: EventRow; role: EventRole }> {
  const session = await requireUser(token);
  const on = options.on ?? db;
  const event = await on.row<EventRow>(sql`SELECT * FROM ${T.events} WHERE id = ${rowId(eventId)}`);
  return { session, ...(await roleOn(on, event, session.user.id, level)) };
}

/**
 * Locks the event and checks the role again, since it may have changed while
 * waiting. Every write to an event takes this first, then ticket types by id.
 * NO KEY UPDATE, not UPDATE: checkout holds a ticket type while its new order
 * takes a key share on the event, and a full row lock here would deadlock.
 */
export async function lockEvent(tx: Tx, userId: number, eventId: number, level: Level): Promise<{ event: EventRow; role: EventRole }> {
  const event = await tx.row<EventRow>(sql`SELECT * FROM ${T.events} WHERE id = ${eventId} FOR NO KEY UPDATE`);
  return roleOn(tx, event, userId, level);
}

/** For changing details and ticket types: cancelled events are frozen. */
export async function lockEditableEvent(tx: Tx, userId: number, eventId: number): Promise<{ event: EventRow; role: EventRole }> {
  const locked = await lockEvent(tx, userId, eventId, "manage");
  if (locked.event.status === "cancelled") throw forbidden();
  return locked;
}
