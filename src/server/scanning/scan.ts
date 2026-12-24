import "server-only";
import { z } from "zod";
import { T, transaction, type Tx } from "@/server/db/client";
import type { EventRow, ScannerDeviceRow } from "@/server/db/rows";
import { sql } from "@/server/db/sql";
import { statsChanged } from "@/server/live/broadcast";
import { iso, requireDevice } from "@/server/scanning/devices";
import { verifyPayload } from "@/server/scanning/signer";
import { parse } from "@/server/validate";
import type { ScanResult } from "@/lib/types";

const request = z.object({
  payload: z.string({ error: "No code read." }).trim().min(1, "No code read.").max(500, "That code is too long."),
});

export async function scanTicket(deviceToken: unknown, payload: unknown): Promise<ScanResult> {
  const { device, event } = await requireDevice(deviceToken);
  return admitTicket(device, event, parse(request, { payload }).payload);
}

type TicketInfo = { status: string; used_at: Date | null; type: string; holder: string; used_by: string | null };

/**
 * Checks one QR code at the gate. The caller must already have authenticated
 * the device.
 *
 * "Admit once" is a single compare-and-set on status = 'valid'. Two phones
 * scanning the same ticket at the same instant both run it; Postgres lets
 * exactly one change the row, and the other sees "already used". The scan
 * record commits with it, so no ticket is ever admitted without a trace.
 */
export async function admitTicket(device: ScannerDeviceRow, event: EventRow, payload: string): Promise<ScanResult> {
  const parsed = await verifyPayload(payload.trim());

  const answer = await transaction(async (tx): Promise<ScanResult> => {
    if (!parsed) return record(tx, device, null, "invalid", "Not a Gatepass ticket, or it has been tampered with.");
    if (parsed.eventId !== device.event_id) return record(tx, device, null, "wrong_event", "This ticket is for a different event.");
    if (event.status === "cancelled") return record(tx, device, parsed.ticketId, "event_cancelled", "This event has been cancelled.");

    const admitted = await tx.run(sql`
      UPDATE ${T.tickets} SET status = 'used', used_at = now(), used_by_device_id = ${device.id}, updated_at = now()
      WHERE id = ${parsed.ticketId} AND event_id = ${device.event_id} AND status = 'valid'`);
    const ticket = await tx.row<TicketInfo>(sql`
      SELECT t.status, t.used_at, tt.name AS type, o.buyer_name AS holder, d.name AS used_by
      FROM ${T.tickets} t
      JOIN ${T.ticket_types} tt ON tt.id = t.ticket_type_id
      JOIN ${T.orders} o ON o.id = t.order_id
      LEFT JOIN ${T.scanner_devices} d ON d.id = t.used_by_device_id
      WHERE t.id = ${parsed.ticketId} AND t.event_id = ${device.event_id}`);
    if (!ticket) return record(tx, device, null, "invalid", "Ticket not found.");

    const shown = { type: ticket.type, holder: ticket.holder };
    if (admitted === 1) return record(tx, device, parsed.ticketId, "admitted", "Admit one.", shown);
    if (ticket.status === "void") return record(tx, device, parsed.ticketId, "void", "This ticket has been cancelled.", shown);
    return record(tx, device, parsed.ticketId, "already_used", "Already used.", shown, ticket.used_at && iso(ticket.used_at), ticket.used_by);
  });

  // After the commit, so a dashboard never counts an admit that was rolled back.
  if (answer.result === "admitted") statsChanged({ eventId: device.event_id });
  return answer;
}

async function record(
  tx: Tx,
  device: ScannerDeviceRow,
  ticketId: string | null,
  result: ScanResult["result"],
  message: string,
  ticket: ScanResult["ticket"] = null,
  usedAt: string | null = null,
  usedBy: string | null = null,
): Promise<ScanResult> {
  // The sub-select stores null for a signed id with no row, instead of failing the foreign key.
  await tx.run(sql`
    INSERT INTO ${T.scans} (event_id, ticket_id, device_id, result, scanned_at)
    VALUES (${device.event_id}, (SELECT id FROM ${T.tickets} WHERE id = ${ticketId}), ${device.id}, ${result}, now())`);
  return { result, message, ticket, used_at: usedAt, used_by: usedBy };
}
