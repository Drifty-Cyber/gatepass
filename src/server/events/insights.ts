import "server-only";
import { z } from "zod";
import type { ConflictRow, EventStats, OrderRow } from "@/lib/types";
import { lapsedQuantity } from "@/server/checkout/release";
import { db, T } from "@/server/db/client";
import { join, sql } from "@/server/db/sql";
import { requireRole } from "@/server/events/access";
import { pageNumber } from "@/server/events/events";
import { parse } from "@/server/validate";

/** Sales and gate numbers, for owners and managers only: scanners see neither money nor buyers. */

const PER_PAGE = 25;
const STATUSES = ["pending", "paid", "expired", "cancelled", "failed", "refund_pending", "refunded", "needs_review"] as const;

const blank = (v: unknown) => (v === "" || v === null ? undefined : v);
const orderFilters = z.object({
  q: z.preprocess(
    blank,
    z
      .string({ error: "Enter a search term." })
      .trim()
      .max(100, "Use at most 100 characters to search.")
      .refine((v) => !/[\u0000-\u001f\u007f]/.test(v), "Remove special characters from the search.")
      .optional(),
  ),
  status: z.preprocess(blank, z.enum(STATUSES, { error: "Choose a valid order status." }).optional()),
  page: z.unknown().optional(),
});

export async function eventStats(token: string, id: number): Promise<EventStats> {
  const { event } = await requireRole(token, id, "manage");

  const types = await db.rows<EventStats["ticket_types"][number] & { reserved: number }>(sql`
    SELECT t.id, t.name, t.capacity, t.sold, greatest(0, t.reserved - ${lapsedQuantity(sql`t.id`)}) AS reserved,
      (SELECT count(*) FROM ${T.tickets} k WHERE k.ticket_type_id = t.id AND k.event_id = t.event_id AND k.status = 'used') AS admitted,
      (SELECT coalesce(sum(i.quantity * i.unit_price_kobo), 0)::bigint FROM ${T.order_items} i JOIN ${T.orders} o ON o.id = i.order_id
       WHERE i.ticket_type_id = t.id AND o.event_id = t.event_id AND o.status = 'paid') AS revenue_kobo
    FROM ${T.ticket_types} t WHERE t.event_id = ${event.id} ORDER BY t.sort_order, t.id`);
  const orders = await db.row<{ paid: number; pending: number; refunds: number; review: number; refunds_waiting: number; refunds_failed: number }>(sql`
    SELECT count(*) FILTER (WHERE status = 'paid') AS paid,
      count(*) FILTER (WHERE status = 'pending' AND expires_at > now()) AS pending,
      count(*) FILTER (WHERE status IN ('refund_pending', 'refunded')) AS refunds,
      count(*) FILTER (WHERE status = 'needs_review') AS review,
      count(*) FILTER (WHERE status = 'refund_pending') AS refunds_waiting,
      count(*) FILTER (WHERE status = 'needs_review' AND EXISTS (
        SELECT 1 FROM ${T.payments} p JOIN ${T.refunds} r ON r.payment_id = p.id WHERE p.order_id = o.id)) AS refunds_failed
    FROM ${T.orders} o WHERE event_id = ${event.id}`);
  const conflicts = await db.row<{ count: number }>(sql`
    SELECT count(*) AS count FROM ${T.scans} WHERE event_id = ${event.id} AND result = 'conflict'`);
  const perMinute = await db.rows<{ minute: Date; admitted: number }>(sql`
    SELECT date_trunc('minute', scanned_at) AS minute, count(*) AS admitted FROM ${T.scans}
    WHERE event_id = ${event.id} AND result = 'admitted' AND scanned_at >= now() - interval '30 minutes'
    GROUP BY 1 ORDER BY 1`);

  const total = (key: "capacity" | "sold" | "reserved" | "admitted" | "revenue_kobo") => types.reduce((sum, type) => sum + type[key], 0);
  return {
    totals: {
      capacity: total("capacity"),
      sold: total("sold"),
      reserved: total("reserved"),
      admitted: total("admitted"),
      revenue_kobo: total("revenue_kobo"),
      orders_paid: orders!.paid,
      orders_pending: orders!.pending,
      refunds: orders!.refunds,
      refunds_waiting: orders!.refunds_waiting,
      refunds_failed: orders!.refunds_failed,
      needs_review: orders!.review,
      scan_conflicts: conflicts!.count,
    },
    ticket_types: types.map(({ id, name, capacity, sold, admitted, revenue_kobo }) => ({ id, name, capacity, sold, admitted, revenue_kobo })),
    admissions_per_minute: perMinute.map((row) => ({ minute: row.minute.toISOString(), admitted: row.admitted })),
  };
}

export async function eventOrders(
  token: string,
  id: number,
  filters: unknown = {},
): Promise<{ data: OrderRow[]; meta: { total: number; page: number; per_page: number } }> {
  const { event } = await requireRole(token, id, "manage");
  const { q, status, page } = parse(orderFilters, filters);
  const current = pageNumber(page);

  const where = [sql`o.event_id = ${event.id}`];
  if (status) where.push(sql`o.status = ${status}`);
  if (q) {
    // The search is plain text: LIKE wildcards in it match only themselves.
    const like = `%${q.toLowerCase().replace(/[\\%_]/g, "\\$&")}%`;
    where.push(sql`(lower(o.reference) LIKE ${like} OR lower(o.buyer_email) LIKE ${like} OR lower(o.buyer_name) LIKE ${like})`);
  }
  const matching = sql`FROM ${T.orders} o WHERE ${join(where, " AND ")}`;

  const count = await db.row<{ total: number }>(sql`SELECT count(*) AS total ${matching}`);
  const rows = await db.rows<Omit<OrderRow, "created_at"> & { created_at: Date }>(sql`
    SELECT o.id, o.reference, o.buyer_name, o.buyer_email, o.status, o.total_kobo, o.created_at,
      (SELECT count(*) FROM ${T.tickets} k WHERE k.order_id = o.id) AS tickets
    ${matching} ORDER BY o.created_at DESC, o.id LIMIT ${PER_PAGE} OFFSET ${(current - 1) * PER_PAGE}`);

  return {
    data: rows.map((row) => ({ ...row, created_at: row.created_at.toISOString() })),
    meta: { total: count!.total, page: current, per_page: PER_PAGE },
  };
}

/**
 * Tickets that let two people in: an offline phone admitted a ticket that
 * another device had already used.
 */
export async function scanConflicts(token: string, id: number): Promise<ConflictRow[]> {
  const { event } = await requireRole(token, id, "manage");
  const rows = await db.rows<
    Omit<ConflictRow, "first_admitted_at" | "second_admitted_at"> & { first_admitted_at: Date | null; second_admitted_at: Date | null }
  >(sql`
    SELECT s.ticket_id, t.name AS ticket_type, o.reference AS order_reference, o.buyer_name AS holder,
      k.used_at AS first_admitted_at, f.name AS first_admitted_by, s.device_scanned_at AS second_admitted_at, d.name AS second_admitted_by
    FROM ${T.scans} s
    JOIN ${T.scanner_devices} d ON d.id = s.device_id
    LEFT JOIN ${T.tickets} k ON k.id = s.ticket_id
    LEFT JOIN ${T.ticket_types} t ON t.id = k.ticket_type_id
    LEFT JOIN ${T.orders} o ON o.id = k.order_id
    LEFT JOIN ${T.scanner_devices} f ON f.id = k.used_by_device_id
    WHERE s.event_id = ${event.id} AND s.result = 'conflict'
    ORDER BY s.device_scanned_at DESC, s.id DESC LIMIT 500`);
  return rows.map((row) => ({
    ...row,
    first_admitted_at: row.first_admitted_at?.toISOString() ?? null,
    second_admitted_at: row.second_admitted_at?.toISOString() ?? null,
  }));
}
