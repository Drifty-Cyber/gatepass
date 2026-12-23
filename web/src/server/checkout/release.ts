import "server-only";
import { db, T, transaction, type Tx } from "@/server/db/client";
import { sql } from "@/server/db/sql";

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

/** Releases holds that were not paid in time, oldest first. */
export async function expireReservations(options: { limit?: number; eventId?: number; budgetMs?: number } = {}): Promise<number> {
  const deadline = Date.now() + (options.budgetMs ?? 20_000);
  const due = await db.rows<{ id: string }>(sql`
    SELECT id FROM ${T.orders}
    WHERE status = 'pending' AND expires_at <= now() AND (${options.eventId ?? null}::bigint IS NULL OR event_id = ${options.eventId ?? null}::bigint)
    ORDER BY expires_at LIMIT ${options.limit ?? 1000}`);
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
