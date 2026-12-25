import { type DBSchema, type IDBPDatabase, openDB } from "idb";
import type { LocalTicket } from "./decide";

/**
 * The phone's offline copy of one event: ticket list, signing key and the
 * queue of scans waiting to upload. Holds no tokens; uploads go through the
 * web server, which keeps the device token in an httpOnly cookie.
 */
export type EventMeta = {
  eventId: number;
  eventTitle: string;
  keyId: string;
  publicKey: string;
  cursor: string;
  ticketTypes: Record<string, string>;
  syncedAt: string;
};

export type QueuedScan = {
  client_scan_id: string;
  eventId: number;
  payload: string;
  scanned_at: string;
  offline_result: "admitted" | "already_used";
};

export type ManifestResponse = {
  event: { id: number; title: string };
  signing_key: { key_id: string; public_key: string };
  ticket_types: Record<string, string>;
  tickets: { id: string; type_id: number; status: LocalTicket["status"]; used_at: string | null; used_by: string | null; holder: string }[];
  full: boolean;
  cursor: string;
};

interface ScannerDB extends DBSchema {
  meta: { key: number; value: EventMeta };
  tickets: { key: string; value: LocalTicket & { eventId: number; key: string }; indexes: { byEvent: number } };
  queue: { key: string; value: QueuedScan; indexes: { byEvent: number } };
}

let dbPromise: Promise<IDBPDatabase<ScannerDB>> | null = null;

function db(): Promise<IDBPDatabase<ScannerDB>> {
  dbPromise ??= openDB<ScannerDB>("gatepass-scanner", 1, {
    upgrade(database) {
      database.createObjectStore("meta", { keyPath: "eventId" });
      database.createObjectStore("tickets", { keyPath: "key" }).createIndex("byEvent", "eventId");
      database.createObjectStore("queue", { keyPath: "client_scan_id" }).createIndex("byEvent", "eventId");
    },
  });
  return dbPromise;
}

const ticketKey = (eventId: number, id: string) => `${eventId}:${id}`;

export async function getMeta(eventId: number): Promise<EventMeta | undefined> {
  return (await db()).get("meta", eventId);
}

export async function applyManifest(eventId: number, manifest: ManifestResponse): Promise<EventMeta> {
  const database = await db();
  const tx = database.transaction(["meta", "tickets"], "readwrite");
  const tickets = tx.objectStore("tickets");

  if (manifest.full) {
    for (const key of await tickets.index("byEvent").getAllKeys(eventId)) {
      await tickets.delete(key);
    }
  }

  for (const t of manifest.tickets) {
    const existing = await tickets.get(ticketKey(eventId, t.id));
    // Never let a stale server copy undo an admit this phone has not uploaded yet.
    const keepLocalUse = existing?.status === "used" && t.status === "valid";
    await tickets.put({
      key: ticketKey(eventId, t.id),
      eventId,
      id: t.id,
      typeId: t.type_id,
      status: keepLocalUse ? "used" : t.status,
      usedAt: keepLocalUse ? existing.usedAt : t.used_at,
      usedBy: keepLocalUse ? existing.usedBy : t.used_by,
      holder: t.holder,
    });
  }

  const meta: EventMeta = {
    eventId,
    eventTitle: manifest.event.title,
    keyId: manifest.signing_key.key_id,
    publicKey: manifest.signing_key.public_key,
    cursor: manifest.cursor,
    ticketTypes: manifest.ticket_types,
    syncedAt: new Date().toISOString(),
  };
  await tx.objectStore("meta").put(meta);
  await tx.done;

  return meta;
}

export async function getTicket(eventId: number, id: string): Promise<LocalTicket | undefined> {
  return (await db()).get("tickets", ticketKey(eventId, id));
}

export async function countTickets(eventId: number): Promise<number> {
  return (await db()).countFromIndex("tickets", "byEvent", eventId);
}

/** Records an admit on this phone straight away, so a second scan here is caught offline too. */
export async function markUsedLocally(eventId: number, id: string, usedBy: string, holder = ""): Promise<void> {
  const database = await db();
  const existing = await database.get("tickets", ticketKey(eventId, id));
  await database.put("tickets", {
    key: ticketKey(eventId, id),
    eventId,
    id,
    typeId: existing?.typeId ?? 0,
    status: "used",
    usedAt: new Date().toISOString(),
    usedBy,
    holder: existing?.holder ?? holder,
  });
}

export async function enqueueScan(scan: QueuedScan): Promise<void> {
  await (await db()).put("queue", scan);
}

export async function pendingScans(eventId: number, limit = 200): Promise<QueuedScan[]> {
  return (await (await db()).getAllFromIndex("queue", "byEvent", eventId)).slice(0, limit);
}

export async function countPending(eventId: number): Promise<number> {
  return (await db()).countFromIndex("queue", "byEvent", eventId);
}

export async function removeFromQueue(ids: string[]): Promise<void> {
  const tx = (await db()).transaction("queue", "readwrite");
  await Promise.all(ids.map((id) => tx.store.delete(id)));
  await tx.done;
}

/** Wipes this event's data from the phone (used when the device stops scanning). */
export async function forgetEvent(eventId: number): Promise<void> {
  const database = await db();
  const tx = database.transaction(["meta", "tickets", "queue"], "readwrite");
  await tx.objectStore("meta").delete(eventId);
  for (const key of await tx.objectStore("tickets").index("byEvent").getAllKeys(eventId)) {
    await tx.objectStore("tickets").delete(key);
  }
  for (const key of await tx.objectStore("queue").index("byEvent").getAllKeys(eventId)) {
    await tx.objectStore("queue").delete(key);
  }
  await tx.done;
}
