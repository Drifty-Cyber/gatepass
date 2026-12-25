import "server-only";
import { z } from "zod";
import { db, T } from "@/server/db/client";
import { sql, empty } from "@/server/db/sql";
import { eventSummary, iso, requireDevice, signingKey } from "@/server/scanning/devices";
import { parse } from "@/server/validate";

const BAD_CURSOR = "That cursor is not a valid time.";
/** The year 10000. Postgres cannot read every time that JavaScript can, such as the year 0. */
const LATEST_MS = 253_402_300_800_000;
const query = z.object({
  since: z.iso
    .datetime({ offset: true, error: BAD_CURSOR })
    .transform((value) => new Date(value))
    .refine((date) => date.getTime() >= 0 && date.getTime() < LATEST_MS, BAD_CURSOR)
    .nullable(),
});

type Row = { id: string; type_id: number; status: "valid" | "used" | "void"; used_at: Date | null; used_by: string | null; buyer_name: string };

/**
 * The ticket list a phone keeps for offline scanning. With a cursor only the
 * tickets that changed after it are returned. Holder names are shortened
 * ("Chidi G.") to keep personal data on phones to a minimum.
 */
export async function manifest(deviceToken: unknown, since: string | null) {
  const { event } = await requireDevice(deviceToken);
  const after = parse(query, { since: since || null }).since;

  // Read before the tickets, from the database clock. updated_at is the start
  // time of the changing transaction, which may commit after this point, so the
  // cursor reaches back a minute: a repeated row is harmless, a missed one is not.
  const clock = await db.row<{ cursor: Date }>(sql`SELECT clock_timestamp() - interval '60 seconds' AS cursor`);

  const tickets = await db.rows<Row>(sql`
    SELECT t.id, t.ticket_type_id AS type_id, t.status, t.used_at, d.name AS used_by, o.buyer_name
    FROM ${T.tickets} t
    JOIN ${T.orders} o ON o.id = t.order_id
    LEFT JOIN ${T.scanner_devices} d ON d.id = t.used_by_device_id
    WHERE t.event_id = ${event.id} ${after === null ? empty : sql`AND t.updated_at > ${after}::timestamptz`}
    ORDER BY t.id`);
  const types = await db.rows<{ id: number; name: string }>(sql`SELECT id, name FROM ${T.ticket_types} WHERE event_id = ${event.id}`);

  return {
    event: eventSummary(event),
    signing_key: await signingKey(event.id),
    ticket_types: Object.fromEntries(types.map((type) => [String(type.id), type.name])),
    tickets: tickets.map(({ buyer_name, used_at, ...ticket }) => ({
      ...ticket,
      used_at: used_at && iso(used_at),
      holder: shortName(buyer_name),
    })),
    full: after === null,
    cursor: iso(clock!.cursor),
  };
}

/** By code points, so an emoji or accented letter is never cut in half. */
function shortName(name: string): string {
  const parts = name.trim().split(/\s+/);
  const first = [...parts[0]].slice(0, 40).join("");
  return parts.length < 2 ? first : `${first} ${[...parts[parts.length - 1]][0].toUpperCase()}.`;
}
