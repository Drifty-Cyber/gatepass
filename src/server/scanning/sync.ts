import "server-only";
import { z } from "zod";
import { UUID_PATTERN } from "@/lib/types";
import { T, transaction, type Tx } from "@/server/db/client";
import type { EventRow, ScannerDeviceRow } from "@/server/db/rows";
import { sql } from "@/server/db/sql";
import { statsChanged } from "@/server/live/broadcast";
import { requireDevice } from "@/server/scanning/devices";
import { verifyPayload } from "@/server/scanning/signer";
import { parse } from "@/server/validate";

const MAX_SYNC_BATCH = 200;
const DAY_MS = 86_400_000;

const offlineScan = z.object({
  client_scan_id: z.string().regex(UUID_PATTERN, "Each scan needs a valid id."),
  payload: z.string().trim().min(1, "Each scan needs a code.").max(500, "That code is too long."),
  scanned_at: z.iso.datetime({ offset: true, error: "Each scan needs a valid time." }),
  offline_result: z.enum(["admitted", "already_used", "rejected"]),
});

const batch = z.object({
  scans: z
    .array(offlineScan)
    .min(1, "Send 1 to 200 scans.")
    .max(MAX_SYNC_BATCH, "Send 1 to 200 scans.")
    .refine((scans) => new Set(scans.map((s) => s.client_scan_id.toLowerCase())).size === scans.length, "Scan ids must not repeat."),
});

export type OfflineScan = z.output<typeof offlineScan>;
export type SyncedScan = {
  client_scan_id: string;
  result: "admitted" | "already_used" | "invalid" | "wrong_event" | "void" | "event_cancelled" | "conflict";
  ticket_id: string | null;
};

/**
 * Applies scans a phone made while it had no connection. Safe to retry: each
 * scan carries an id generated on the phone, and a scan already recorded
 * returns its stored result.
 */
export async function syncScans(deviceToken: unknown, scans: unknown): Promise<{ results: SyncedScan[] }> {
  const { device, event } = await requireDevice(deviceToken);
  const results: SyncedScan[] = [];
  try {
    for (const scan of parse(batch, { scans }).scans) results.push(await applyOfflineScan(device, event, scan));
  } finally {
    // In finally: scans committed before a failure still changed the counter.
    if (results.some((r) => r.result === "admitted")) statsChanged({ eventId: device.event_id });
  }
  return { results };
}

/**
 * Replays one offline scan with the same compare-and-set as online scanning,
 * in one transaction with its record. The phone already let the person in (or
 * not), so if another device had admitted the ticket, two people got in on one
 * ticket: that is stored as a conflict for the organiser. The caller must
 * already have authenticated the device and validated the scan.
 */
export async function applyOfflineScan(device: ScannerDeviceRow, event: EventRow, scan: OfflineScan): Promise<SyncedScan> {
  const clientScanId = scan.client_scan_id.toLowerCase();
  const scannedAt = clampDeviceTime(event, scan.scanned_at);
  const parsed = await verifyPayload(scan.payload.trim());

  return transaction(async (tx) => {
    // A retry running in parallel waits here, then finds the first one's row.
    await tx.row(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`scan:${clientScanId}`}, 0))`);
    const existing = await tx.row<{ device_id: number; result: SyncedScan["result"]; ticket_id: string | null }>(sql`
      SELECT device_id, result, ticket_id FROM ${T.scans} WHERE client_scan_id = ${clientScanId}`);
    if (existing) {
      // Another device cannot claim this id (UUIDs do not collide by accident).
      const own = existing.device_id === device.id;
      return { client_scan_id: clientScanId, result: own ? existing.result : "invalid", ticket_id: own ? existing.ticket_id : null };
    }

    const { result, ticketId } = await decide(tx, device, event, scan, parsed, scannedAt);
    await tx.run(sql`
      INSERT INTO ${T.scans} (event_id, ticket_id, device_id, client_scan_id, result, scanned_at, device_scanned_at, offline)
      VALUES (${device.event_id}, (SELECT id FROM ${T.tickets} WHERE id = ${ticketId}), ${device.id}, ${clientScanId}, ${result},
              now(), ${scannedAt}, true)`);
    return { client_scan_id: clientScanId, result, ticket_id: ticketId };
  });
}

async function decide(
  tx: Tx,
  device: ScannerDeviceRow,
  event: EventRow,
  scan: OfflineScan,
  parsed: { ticketId: string; eventId: number } | null,
  scannedAt: Date,
): Promise<{ result: SyncedScan["result"]; ticketId: string | null }> {
  if (!parsed) return { result: "invalid", ticketId: null };
  if (parsed.eventId !== device.event_id) return { result: "wrong_event", ticketId: null };
  const { ticketId } = parsed;
  if (event.status === "cancelled") return { result: "event_cancelled", ticketId };

  const admitted = await tx.run(sql`
    UPDATE ${T.tickets} SET status = 'used', used_at = ${scannedAt}, used_by_device_id = ${device.id}, updated_at = now()
    WHERE id = ${ticketId} AND event_id = ${device.event_id} AND status = 'valid'`);
  if (admitted === 1) return { result: "admitted", ticketId };

  const ticket = await tx.row<{ status: string; used_by_device_id: number | null }>(sql`
    SELECT status, used_by_device_id FROM ${T.tickets} WHERE id = ${ticketId} AND event_id = ${device.event_id}`);
  if (!ticket) return { result: "invalid", ticketId: null };
  if (ticket.status === "void") return { result: "void", ticketId };

  const doubleEntry = scan.offline_result === "admitted" && ticket.used_by_device_id !== device.id;
  return { result: doubleEntry ? "conflict" : "already_used", ticketId };
}

/** Phone clocks drift. Never accept a time in the future, or long before the event. */
function clampDeviceTime(event: EventRow, scannedAt: string): Date {
  const earliest = event.starts_at.getTime() - DAY_MS;
  // Raise to the earliest allowed time first, then cap at now, so the result
  // is never in the future, even for doors opening early.
  return new Date(Math.min(Math.max(Date.parse(scannedAt), earliest), Date.now()));
}
