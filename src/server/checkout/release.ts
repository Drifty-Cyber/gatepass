import "server-only";
import { db, T, transaction, type Tx } from "@/server/db/client";
import { empty, type Sql, sql } from "@/server/db/sql";

export type ItemRow = { ticket_type_id: number; quantity: number };

/** Always in ascending ticket type order, so two transactions never deadlock. */
export const itemsOf = (tx: Tx, orderId: string): Promise<ItemRow[]> =>
  tx.rows<ItemRow>(sql`SELECT ticket_type_id, quantity FROM ${T.order_items} WHERE order_id = ${orderId} ORDER BY ticket_type_id`);

export async function returnHeldStock(tx: Tx, items: readonly ItemRow[]): Promise<void> {
  for (const item of items) {
    await tx.run(sql`
      UPDATE ${T.ticket_types} SET reserved = reserved - ${item.quantity}, updated_at = now() WHERE id = ${item.ticket_type_id}`);
  }
}

/**
 * Gives a pending order's held tickets back to the pool.
 *
 * The status change is a compare-and-set (WHERE status = 'pending'), so if
 * the buyer cancels while expiry runs, or a payment lands at the same moment,
 * exactly one of them wins and stock is released once. Returns false if this
 * call lost. Expiry also re-checks the time, because starting to pay extends it.
 */
export function releaseReservation(orderId: string, to: "expired" | "cancelled" | "failed"): Promise<boolean> {
  return transaction(async (tx) => {
    const won = await tx.run(sql`
      UPDATE ${T.orders} SET status = ${to}, released_at = now(), updated_at = now()
      WHERE id = ${orderId} AND status = 'pending' AND (${to}::text <> 'expired' OR expires_at <= clock_timestamp())`);
    if (won === 0) return false;
    await returnHeldStock(tx, await itemsOf(tx, orderId));
    return true;
  });
}

/**
 * Tickets of one type still marked as reserved by holds that have run out.
 * The tick may be many minutes away, so anything that shows availability takes
 * these off `reserved`.
 */
export const lapsedQuantity = (ticketTypeId: Sql): Sql => sql`(
  SELECT coalesce(sum(li.quantity), 0)::int FROM ${T.order_items} li JOIN ${T.orders} lo ON lo.id = li.order_id
  WHERE li.ticket_type_id = ${ticketTypeId} AND lo.status = 'pending' AND lo.expires_at <= now())`;

/**
 * Puts the stock of lapsed holds on one ticket type back on sale now, for a
 * buyer who needs it. True when another try is worthwhile: something was freed
 * here, or there is enough because a parallel buyer freed it first.
 */
export async function freeLapsedStock(ticketTypeId: number, quantity: number): Promise<boolean> {
  // Every hold is for at least one ticket, so this many always covers the need.
  if ((await expireReservations({ ticketTypeId, limit: Math.max(quantity, 20), budgetMs: 5000 })) > 0) return true;
  const left = await db.row<{ enough: boolean }>(sql`
    SELECT sold + reserved + ${quantity}::int <= capacity AS enough FROM ${T.ticket_types} WHERE id = ${ticketTypeId}`);
  return left?.enough ?? false;
}

/** Releases holds that were not paid in time, oldest first. */
export async function expireReservations(options: { limit?: number; eventId?: number; ticketTypeId?: number; budgetMs?: number } = {}): Promise<number> {
  const deadline = Date.now() + (options.budgetMs ?? 20_000);
  const scope = [
    options.eventId === undefined ? empty : sql`AND o.event_id = ${options.eventId}`,
    options.ticketTypeId === undefined
      ? empty
      : sql`AND EXISTS (SELECT 1 FROM ${T.order_items} i WHERE i.order_id = o.id AND i.ticket_type_id = ${options.ticketTypeId})`,
  ];
  const due = await db.rows<{ id: string }>(sql`
    SELECT o.id FROM ${T.orders} o
    WHERE o.status = 'pending' AND o.expires_at <= now() ${scope[0]} ${scope[1]}
    ORDER BY o.expires_at LIMIT ${options.limit ?? 1000}`);
  let released = 0;
  for (const { id } of due) {
    if (Date.now() > deadline) break;
    try {
      if (await releaseReservation(id, "expired")) released++;
    } catch (error) {
      // One bad order must not keep every hold behind it.
      console.error("Could not release a lapsed hold.", { order_id: id, error });
    }
  }
  return released;
}
