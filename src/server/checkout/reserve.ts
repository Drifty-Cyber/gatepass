import "server-only";
import { randomUUID } from "node:crypto";
import { freeLapsedStock } from "@/server/checkout/release";
import { encrypt, randomHex, randomString, safeEqual, sha256 } from "@/server/crypto";
import { db, isUniqueViolation, T, transaction, type Tx } from "@/server/db/client";
import { type EventRow, type OrderRow, remaining, salesState, type TicketTypeRow } from "@/server/db/rows";
import { join, sql } from "@/server/db/sql";
import { AppError } from "@/server/errors";

export const HOLD_MINUTES = 15;
export const MAX_TICKETS_PER_ORDER = 20;
export const MAX_PENDING_ORDERS_PER_BUYER = 2;
export const ORDER_TOKEN_CONTEXT = "orders.access_token";

/** No look-alikes: 0, 1, I and O are left out. */
const REFERENCE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

export type Reservation = {
  event: Pick<EventRow, "id" | "status" | "ends_at" | "currency">;
  buyerName: string;
  buyerEmail: string;
  /** Ticket type id to quantity. */
  quantities: ReadonlyMap<number, number>;
  idempotencyKey: string;
};

/**
 * Holds tickets for a buyer for a short time while they pay.
 *
 * Overselling is prevented by one conditional UPDATE per ticket type:
 *
 *     UPDATE ticket_types SET reserved = reserved + :qty
 *     WHERE id = :id AND sold + reserved + :qty <= capacity
 *
 * Postgres takes a row lock for the UPDATE and re-checks the WHERE clause
 * against the latest committed row, so concurrent buyers queue on that row and
 * the last one sees the true remaining stock. Zero rows means not enough
 * stock, and the whole order rolls back. Types are always taken in ascending
 * id order to avoid deadlocks. The CHECK constraint on ticket_types is the
 * backstop if this is ever bypassed.
 */
export async function reserveTickets(input: Reservation): Promise<{ order: OrderRow; replayed: boolean }> {
  const quantities = [...input.quantities].sort(([a], [b]) => a - b);
  const requestHash = sha256(JSON.stringify([input.event.id, input.buyerName, input.buyerEmail, quantities]));

  const existing = await findByKey(db, input.idempotencyKey);
  if (existing) return replay(existing, requestHash);

  const tryOnce = () => transaction((tx) => reserve(tx, input, quantities, requestHash));
  try {
    // The tick that frees lapsed holds can be a long way off. Never turn a buyer
    // away because of a hold that has already ended. Each ticket type may need
    // freeing once, and once more if another buyer takes what was freed.
    for (let tries = quantities.length + 1; ; tries--) {
      try {
        return await tryOnce();
      } catch (error) {
        const typeId = error instanceof AppError && error.code === "sold_out" ? Number(error.details?.ticket_type_id) : null;
        if (typeId === null || tries <= 0 || !(await freeLapsedStock(typeId, input.quantities.get(typeId) ?? 1))) throw error;
      }
    }
  } catch (error) {
    // A concurrent request with the same Idempotency-Key won the race.
    if (isUniqueViolation(error, "orders_idempotency_key_key")) {
      const winner = await findByKey(db, input.idempotencyKey);
      if (winner) return replay(winner, requestHash);
    }
    throw error;
  }
}

const findByKey = (on: Pick<Tx, "row">, key: string) => on.row<OrderRow>(sql`SELECT * FROM ${T.orders} WHERE idempotency_key = ${key}`);

function replay(order: OrderRow, requestHash: string): { order: OrderRow; replayed: true } {
  if (!safeEqual(order.request_hash, requestHash)) {
    throw new AppError(409, "This Idempotency-Key was already used for a different order.", "idempotency_key_reused");
  }
  return { order, replayed: true };
}

async function reserve(tx: Tx, input: Reservation, quantities: [number, number][], requestHash: string) {
  const { event, buyerEmail } = input;

  // One checkout at a time per buyer and event, so parallel requests cannot
  // slip past the open orders limit below. Ends with the transaction.
  await tx.row(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`reserve:${event.id}:${buyerEmail}`}, 0))`);
  const existing = await findByKey(tx, input.idempotencyKey);
  if (existing) return replay(existing, requestHash);

  await validate(tx, input, quantities);

  let total = 0;
  const prices: number[] = [];
  for (const [typeId, quantity] of quantities) {
    // The price is read from the locked row, so the buyer pays the price that
    // applied at the moment the stock was taken.
    const taken = await tx.row<{ price_kobo: number }>(sql`
      UPDATE ${T.ticket_types} SET reserved = reserved + ${quantity}, updated_at = now()
      WHERE id = ${typeId} AND event_id = ${event.id} AND sold + reserved + ${quantity} <= capacity
      RETURNING price_kobo`);
    if (!taken) {
      const type = await tx.row<TicketTypeRow>(sql`SELECT * FROM ${T.ticket_types} WHERE id = ${typeId}`);
      const left = type ? remaining(type) : 0;
      throw new AppError(409, left === 0 ? `${type?.name ?? "This ticket"} is sold out.` : `Only ${left} ${type!.name} ticket(s) left.`, "sold_out", {
        ticket_type_id: typeId,
        remaining: left,
      });
    }
    prices.push(taken.price_kobo);
    total += taken.price_kobo * quantity;
  }

  const id = randomUUID();
  const order = await tx.row<OrderRow>(sql`
    INSERT INTO ${T.orders} (id, reference, event_id, buyer_name, buyer_email, total_kobo, currency, idempotency_key, request_hash, access_token, expires_at)
    VALUES (${id}, ${await newReference(tx)}, ${event.id}, ${input.buyerName}, ${buyerEmail}, ${total}, ${event.currency},
            ${input.idempotencyKey}, ${requestHash}, ${encrypt(randomHex(32), ORDER_TOKEN_CONTEXT)}, clock_timestamp() + make_interval(mins => ${HOLD_MINUTES}))
    RETURNING *`);
  await tx.run(sql`
    INSERT INTO ${T.order_items} (order_id, ticket_type_id, quantity, unit_price_kobo)
    VALUES ${join(quantities.map(([typeId, quantity], i) => sql`(${id}, ${typeId}, ${quantity}, ${prices[i]})`))}`);
  return { order: order!, replayed: false };
}

async function validate(tx: Tx, { event, buyerEmail }: Reservation, quantities: [number, number][]): Promise<void> {
  if (event.status !== "published") throw new AppError(409, "This event is not on sale.", "event_not_on_sale");
  if (quantities.reduce((sum, [, quantity]) => sum + quantity, 0) > MAX_TICKETS_PER_ORDER) {
    throw new AppError(422, `You can buy at most ${MAX_TICKETS_PER_ORDER} tickets in one order.`, "order_too_large");
  }

  const types = await tx.rows<TicketTypeRow>(sql`
    SELECT * FROM ${T.ticket_types} WHERE event_id = ${event.id} AND id = ANY(${quantities.map(([typeId]) => typeId)}::bigint[])`);
  const byId = new Map(types.map((type) => [type.id, type]));
  if (byId.size !== quantities.length) {
    throw new AppError(422, "One of the ticket types does not belong to this event.", "unknown_ticket_type");
  }

  for (const [typeId, quantity] of quantities) {
    const type = byId.get(typeId)!;
    const state = salesState(type, event.ends_at);
    if (state === "not_started" || state === "ended") {
      throw new AppError(409, `${type.name} is not on sale.`, "not_on_sale", { ticket_type_id: typeId });
    }
    if (quantity > type.per_order_limit) {
      throw new AppError(422, `You can buy at most ${type.per_order_limit} ${type.name} ticket(s) per order.`, "over_per_order_limit", {
        ticket_type_id: typeId,
        limit: type.per_order_limit,
      });
    }
  }

  // Stops one buyer holding stock across many open checkouts. IP rate limits
  // cover the case of many made-up email addresses.
  const open = await tx.row<{ count: number }>(sql`
    SELECT count(*) AS count FROM ${T.orders}
    WHERE event_id = ${event.id} AND buyer_email = ${buyerEmail} AND status = 'pending' AND expires_at > clock_timestamp()`);
  if (open!.count >= MAX_PENDING_ORDERS_PER_BUYER) {
    throw new AppError(429, "You already have tickets on hold for this event. Finish or cancel that checkout first.", "too_many_open_orders");
  }
}

/** "GP-7KQ2M9XA" */
async function newReference(tx: Tx): Promise<string> {
  for (;;) {
    const reference = `GP-${randomString(8, REFERENCE_ALPHABET)}`;
    if (!(await tx.row(sql`SELECT 1 AS taken FROM ${T.orders} WHERE reference = ${reference}`))) return reference;
  }
}
