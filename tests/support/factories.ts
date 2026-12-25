import { randomUUID } from "node:crypto";
import { reserveTickets } from "@/server/checkout/reserve";
import { db, T } from "@/server/db/client";
import type { EventRow, EventStatus, OrderRow, ScannerDeviceRow, StaffRole, TicketTypeRow, UserRow } from "@/server/db/rows";
import { identifier, join, sql } from "@/server/db/sql";
import { confirmFreeOrder } from "@/server/payments/confirm";
import { payloadsFor } from "@/server/scanning/signer";

let counter = 0;
const next = () => `${++counter}-${randomUUID().slice(0, 8)}`;
export const hours = (n: number): Date => new Date(Date.now() + n * 3_600_000);

async function insert<R>(table: keyof typeof T, values: Record<string, unknown>): Promise<R> {
  const row = await db.row<R>(sql`
    INSERT INTO ${T[table]} (${join(Object.keys(values).map((key) => identifier(key)))}) VALUES (${join(Object.values(values).map((value) => sql`${value}`))})
    RETURNING *`);
  return row!;
}

/** Password is unusable: tests that sign in should register through the real code. */
export const makeUser = (values: Partial<UserRow> = {}): Promise<UserRow> =>
  insert("users", { name: "Test User", email: `user-${next()}@example.com`, email_verified_at: new Date(), password: "!", ...values });

/** Published, starting in a week, unless told otherwise. */
export async function makeEvent(values: Partial<Omit<EventRow, "id">> = {}): Promise<EventRow> {
  const status: EventStatus = values.status ?? "published";
  return insert("events", {
    organiser_id: values.organiser_id ?? (await makeUser()).id,
    slug: `event-${next()}`,
    title: "Test Event",
    venue_name: "Test Hall",
    starts_at: hours(24 * 7),
    ends_at: hours(24 * 7 + 5),
    status,
    published_at: status === "draft" ? null : new Date(),
    ...values,
  });
}

export const makeType = (event: Pick<EventRow, "id">, values: Partial<Omit<TicketTypeRow, "id">> = {}): Promise<TicketTypeRow> =>
  insert("ticket_types", { event_id: event.id, name: "Regular", price_kobo: 500_000, capacity: 100, ...values });

export const makeStaff = (event: Pick<EventRow, "id">, user: Pick<UserRow, "id">, role: StaffRole) =>
  insert<{ id: number }>("event_staff", { event_id: event.id, user_id: user.id, role });

export const makeDevice = (event: Pick<EventRow, "id" | "organiser_id">, values: Partial<ScannerDeviceRow> = {}): Promise<ScannerDeviceRow> =>
  insert("scanner_devices", { event_id: event.id, user_id: event.organiser_id, name: `Gate ${next()}`, ...values });

export async function makeOrder(
  event: EventRow,
  quantities: Record<number, number>,
  values: { name?: string; email?: string; key?: string } = {},
): Promise<OrderRow> {
  const { order } = await reserveTickets({
    event,
    buyerName: values.name ?? "Chidi Goodluck",
    buyerEmail: values.email ?? `buyer-${next()}@example.com`,
    quantities: new Map(Object.entries(quantities).map(([id, quantity]) => [Number(id), quantity])),
    idempotencyKey: values.key ?? `test-key-${randomUUID()}`,
  });
  return order;
}

/** Issues real, signed tickets through a free order. */
export async function makeTickets(event: EventRow, count = 1, name = "Chidi Goodluck"): Promise<{ order: OrderRow; tickets: { id: string; payload: string }[] }> {
  const type = await makeType(event, { price_kobo: 0, per_order_limit: 20 });
  const order = await makeOrder(event, { [type.id]: count }, { name });
  await confirmFreeOrder(order.id);
  const rows = await db.rows<{ id: string }>(sql`SELECT id FROM ${T.tickets} WHERE order_id = ${order.id} ORDER BY id`);
  const payloads = await payloadsFor(event.id, rows.map((row) => row.id));
  return { order, tickets: rows.map((row, i) => ({ id: row.id, payload: payloads[i] })) };
}

/** Reads one row back, for checking what was really stored. */
export async function fresh<R = Record<string, unknown>>(table: keyof typeof T, id: number | string): Promise<R> {
  const row = await db.row<R>(sql`SELECT * FROM ${T[table]} WHERE id = ${id}`);
  if (!row) throw new Error(`${table} ${id} does not exist.`);
  return row;
}

export const countRows = async (table: keyof typeof T): Promise<number> =>
  (await db.row<{ count: number }>(sql`SELECT count(*) AS count FROM ${T[table]}`))!.count;

/** Queued jobs of one type. */
export const jobsOf = (type: string) =>
  db.rows<{ id: number; payload: Record<string, unknown>; status: string; attempts: number }>(sql`SELECT * FROM ${T.jobs} WHERE type = ${type} ORDER BY id`);
