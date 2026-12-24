import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import {
  applyManifest,
  countPending,
  countTickets,
  enqueueScan,
  forgetEvent,
  getTicket,
  type ManifestResponse,
  markUsedLocally,
  pendingScans,
  removeFromQueue,
} from "./store";

const manifest = (overrides: Partial<ManifestResponse> = {}): ManifestResponse => ({
  event: { id: 7, title: "Lagos Tech Fest" },
  signing_key: { key_id: "abcdefghij", public_key: "AAAA" },
  ticket_types: { "1": "Regular" },
  tickets: [
    { id: "a", type_id: 1, status: "valid", used_at: null, used_by: null, holder: "Ada O." },
    { id: "b", type_id: 1, status: "valid", used_at: null, used_by: null, holder: "Bola K." },
  ],
  full: true,
  cursor: "2026-12-14T18:00:00Z",
  ...overrides,
});

describe("offline store", () => {
  it("replaces the list on a full download and merges deltas", async () => {
    await applyManifest(7, manifest());
    expect(await countTickets(7)).toBe(2);

    await applyManifest(7, manifest({ full: false, tickets: [{ id: "b", type_id: 1, status: "used", used_at: "2026-12-14T18:05:00Z", used_by: "Gate B", holder: "Bola K." }] }));
    expect((await getTicket(7, "b"))?.status).toBe("used");
    expect(await countTickets(7)).toBe(2);

    await applyManifest(7, manifest({ tickets: [{ id: "c", type_id: 1, status: "valid", used_at: null, used_by: null, holder: "C D." }] }));
    expect(await countTickets(7)).toBe(1);
    await forgetEvent(7);
  });

  it("keeps a local admit when an older server copy still says valid", async () => {
    await applyManifest(8, manifest({ event: { id: 8, title: "X" } }));
    await markUsedLocally(8, "a", "Gate A");

    await applyManifest(8, manifest({ event: { id: 8, title: "X" }, full: false, tickets: [{ id: "a", type_id: 1, status: "valid", used_at: null, used_by: null, holder: "Ada O." }] }));

    expect(await getTicket(8, "a")).toMatchObject({ status: "used", usedBy: "Gate A" });
    await forgetEvent(8);
  });

  it("queues scans per event and removes them once uploaded", async () => {
    await enqueueScan({ client_scan_id: "s1", eventId: 9, payload: "p1", scanned_at: "2026-12-14T19:00:00Z", offline_result: "admitted" });
    await enqueueScan({ client_scan_id: "s2", eventId: 9, payload: "p2", scanned_at: "2026-12-14T19:01:00Z", offline_result: "already_used" });
    await enqueueScan({ client_scan_id: "s3", eventId: 10, payload: "p3", scanned_at: "2026-12-14T19:02:00Z", offline_result: "admitted" });

    expect((await pendingScans(9)).map((s) => s.client_scan_id).sort()).toEqual(["s1", "s2"]);
    await removeFromQueue(["s1"]);
    expect(await countPending(9)).toBe(1);
    expect(await countPending(10)).toBe(1);
  });

  it("wipes an event's tickets and queue when the device stops scanning", async () => {
    await applyManifest(11, manifest({ event: { id: 11, title: "Y" } }));
    await enqueueScan({ client_scan_id: "s9", eventId: 11, payload: "p", scanned_at: "2026-12-14T19:00:00Z", offline_result: "admitted" });

    await forgetEvent(11);

    expect(await countTickets(11)).toBe(0);
    expect(await countPending(11)).toBe(0);
  });
});
