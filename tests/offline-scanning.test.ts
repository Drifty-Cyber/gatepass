import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { issueToken } from "@/server/auth/sessions";
import { db, T } from "@/server/db/client";
import type { EventRow } from "@/server/db/rows";
import { sql } from "@/server/db/sql";
import { statsChanged } from "@/server/live/broadcast";
import { registerDevice, requireDevice } from "@/server/scanning/devices";
import { manifest } from "@/server/scanning/manifest";
import { scanTicket } from "@/server/scanning/scan";
import { applyOfflineScan, syncScans } from "@/server/scanning/sync";
import { countRows, fresh, hours, makeEvent, makeStaff, makeTickets, makeUser } from "./support/factories";

vi.mock("@/server/live/broadcast", () => ({ statsChanged: vi.fn() }));
beforeEach(() => vi.mocked(statsChanged).mockClear());
/** Issuing tickets also reports, by order id; these are the gate's own reports. */
const gateCalls = () => vi.mocked(statsChanged).mock.calls.map(([target]) => target).filter((target) => "eventId" in target);

async function device(event: EventRow, name = "Gate A"): Promise<string> {
  const user = await makeUser();
  await makeStaff(event, user, "scanner");
  const login = await issueToken(db, { userId: user.id, name: "web", ability: "*", expiresAt: hours(1) });
  return (await registerDevice(login.token, event.id, { name })).token;
}

const offline = (payload: string, result = "admitted", at = new Date(Date.now() - 300_000).toISOString(), id: string = randomUUID()) => ({
  client_scan_id: id,
  payload,
  scanned_at: at,
  offline_result: result,
});
const results = async (token: string, scans: unknown[]) => (await syncScans(token, scans)).results.map((r) => r.result);
const ticket = (id: string) => fresh<{ status: string; used_at: Date }>("tickets", id);
const live = () => makeEvent({ starts_at: hours(-1), ends_at: hours(4) });
/** Puts past changes well outside the cursor's overlap. */
const age = () => db.run(sql`UPDATE ${T.tickets} SET updated_at = now() - interval '5 minutes'`);

describe("ticket manifest", () => {
  it("gives a device the full ticket list for its own event only, without personal data", async () => {
    const event = await makeEvent();
    const other = await makeEvent();
    const { tickets } = await makeTickets(event, 3);
    await makeTickets(other, 2);
    const response = await manifest(await device(event), null);

    expect(response.full).toBe(true);
    expect(response.tickets.map((t) => t.id)).toEqual(tickets.map((t) => t.id).sort());
    expect(response.tickets[0]).toEqual({
      id: expect.any(String),
      type_id: expect.any(Number),
      status: "valid",
      used_at: null,
      used_by: null,
      holder: "Chidi G.",
    });
    expect(response.ticket_types).toEqual({ [response.tickets[0].type_id]: "Regular" });
    expect(response.event.id).toBe(event.id);
    expect(response.signing_key.public_key).toBeTruthy();
    expect(response.cursor).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00$/);
    const json = JSON.stringify(response);
    for (const secret of ["Goodluck", "@example.com", "secret_key"]) expect(json).not.toContain(secret);
  });

  it("shortens names by whole characters", async () => {
    const event = await makeEvent();
    await makeTickets(event, 1, "Ada");
    await makeTickets(event, 1, "  Ngozi   Ada  éze ");
    const response = await manifest(await device(event), null);

    expect(response.tickets.map((t) => t.holder).sort()).toEqual(["Ada", "Ngozi É."]);
  });

  it("sends only changes after a cursor", async () => {
    const event = await makeEvent();
    const { tickets } = await makeTickets(event, 3);
    const token = await device(event);
    await age();
    const { cursor } = await manifest(token, null);
    await scanTicket(token, tickets[1].payload);
    const delta = await manifest(token, cursor);

    expect(delta.full).toBe(false);
    expect(delta.tickets).toEqual([expect.objectContaining({ id: tickets[1].id, status: "used", used_by: "Gate A" })]);
  });

  it("still sends a change that started shortly before the cursor was taken", async () => {
    const event = await makeEvent();
    const { tickets } = await makeTickets(event);
    const token = await device(event);
    await age();
    const { cursor } = await manifest(token, null);
    // A slow transaction: stamped before the download, committed after it.
    await db.run(sql`UPDATE ${T.tickets} SET status = 'void', updated_at = now() - interval '30 seconds' WHERE id = ${tickets[0].id}`);

    expect((await manifest(token, cursor)).tickets).toHaveLength(1);
  });

  it("rejects a cursor that is not a time", async () => {
    const token = await device(await makeEvent());
    await expect(manifest(token, "yesterday'; --")).rejects.toMatchObject({ status: 422 });
    expect((await manifest(token, "")).full).toBe(true);
  });

  it("rejects times the database cannot read, and accepts any offset", async () => {
    const token = await device(await makeEvent());
    for (const since of ["0000-01-01T00:00:00Z", "0001-01-01T00:00:00+23:59", "1969-12-31T23:59:59Z", "9999-12-31T23:59:59-23:59"]) {
      await expect(manifest(token, since), since).rejects.toMatchObject({ status: 422 });
    }
    for (const since of ["1970-01-01T00:00:00Z", "2026-12-24T10:00:00+23:59", "9999-12-31T23:59:59Z"]) {
      expect((await manifest(token, since)).full, since).toBe(false);
    }
  });
});

describe("syncing offline scans", () => {
  it("makes offline admits official and keeps the phone time", async () => {
    const event = await live();
    const { tickets } = await makeTickets(event);
    const token = await device(event);
    const at = new Date(Math.floor(Date.now() / 1000) * 1000 - 420_000);
    const scan = offline(tickets[0].payload, "admitted", at.toISOString());

    expect(await syncScans(token, [scan])).toEqual({
      results: [{ client_scan_id: scan.client_scan_id, result: "admitted", ticket_id: tickets[0].id }],
    });
    expect((await ticket(tickets[0].id)).used_at.getTime()).toBe(at.getTime());
    const row = await db.row<{ offline: boolean; device_scanned_at: Date }>(sql`SELECT * FROM ${T.scans}`);
    expect(row).toMatchObject({ offline: true, device_scanned_at: at });
    expect(gateCalls()).toEqual([{ eventId: event.id }]);
  });

  it("records the same scan once when a sync is retried", async () => {
    const event = await makeEvent();
    const { tickets } = await makeTickets(event);
    const token = await device(event);
    const scan = offline(tickets[0].payload);

    expect(await results(token, [scan])).toEqual(["admitted"]);
    expect(await results(token, [{ ...scan, client_scan_id: scan.client_scan_id.toUpperCase() }])).toEqual(["admitted"]);
    expect(await countRows("scans")).toBe(1);
  });

  it("stores one row when the same scan arrives many times at once", async () => {
    const event = await makeEvent();
    const { tickets } = await makeTickets(event);
    const { device: row, event: current } = await requireDevice(await device(event));
    const scan = { ...offline(tickets[0].payload), offline_result: "admitted" as const };
    const answers = await Promise.all(Array.from({ length: 8 }, () => applyOfflineScan(row, current, scan)));

    for (const answer of answers) expect(answer).toEqual({ client_scan_id: scan.client_scan_id, result: "admitted", ticket_id: tickets[0].id });
    expect(await countRows("scans")).toBe(1);
  });

  it("reports a conflict when two offline phones admitted the same ticket", async () => {
    const event = await makeEvent();
    const { tickets } = await makeTickets(event);
    const gateA = await device(event, "Gate A");
    const gateB = await device(event, "Gate B");

    expect(await results(gateA, [offline(tickets[0].payload)])).toEqual(["admitted"]);
    expect(await results(gateB, [offline(tickets[0].payload)])).toEqual(["conflict"]);
    expect(await countRows("scans")).toBe(2);
  });

  it("is not a conflict when the phone itself turned the person away, or scanned twice", async () => {
    const event = await makeEvent();
    const { tickets } = await makeTickets(event);
    const gateA = await device(event, "Gate A");
    const gateB = await device(event, "Gate B");

    expect(await results(gateA, [offline(tickets[0].payload), offline(tickets[0].payload)])).toEqual(["admitted", "already_used"]);
    expect(await results(gateB, [offline(tickets[0].payload, "already_used"), offline(tickets[0].payload, "rejected")])).toEqual([
      "already_used",
      "already_used",
    ]);
  });

  it("rejects forged, foreign, void and cancelled-event scans", async () => {
    const event = await makeEvent();
    const other = await makeEvent();
    const { tickets: foreign } = await makeTickets(other);
    const { tickets } = await makeTickets(event, 2);
    const token = await device(event);
    await db.run(sql`UPDATE ${T.tickets} SET status = 'void' WHERE id = ${tickets[1].id}`);

    expect(await results(token, [offline("GP1.forged"), offline(foreign[0].payload), offline(tickets[1].payload)])).toEqual([
      "invalid",
      "wrong_event",
      "void",
    ]);
    await db.run(sql`UPDATE ${T.events} SET status = 'cancelled' WHERE id = ${event.id}`);
    expect(await results(token, [offline(tickets[0].payload)])).toEqual(["event_cancelled"]);
    expect((await ticket(tickets[0].id)).status).toBe("valid");
    expect((await ticket(foreign[0].id)).status).toBe("valid");
    expect(gateCalls()).toEqual([]);
  });

  it("does not trust phone clocks set in the future or far in the past", async () => {
    const event = await live();
    const { tickets } = await makeTickets(event, 2);
    await syncScans(await device(event), [
      offline(tickets[0].payload, "admitted", "2099-01-01T00:00:00Z"),
      offline(tickets[1].payload, "admitted", "0001-01-01T00:00:00Z"),
    ]);

    expect((await ticket(tickets[0].id)).used_at.getTime()).toBeLessThanOrEqual(Date.now());
    expect((await ticket(tickets[1].id)).used_at.getTime()).toBe(event.starts_at.getTime() - 86_400_000);
  });

  it("never records a future time, even before the event starts", async () => {
    const event = await makeEvent({ starts_at: hours(72), ends_at: hours(77) });
    const { tickets } = await makeTickets(event);
    await syncScans(await device(event), [offline(tickets[0].payload)]);

    expect((await ticket(tickets[0].id)).used_at.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it("validates the batch before applying any of it", async () => {
    const event = await makeEvent();
    const { tickets } = await makeTickets(event);
    const token = await device(event);
    const good = offline(tickets[0].payload);
    const bad: unknown[] = [
      [],
      null,
      "scans",
      [good, offline("x", "admitted", undefined, "not-a-uuid")],
      [good, good],
      [good, offline("x", "made_up_result")],
      [good, offline("x", "admitted", "soon")],
      [good, offline("x".repeat(501))],
      [good, offline("")],
      Array.from({ length: 201 }, () => offline("x")),
    ];

    for (const scans of bad) await expect(syncScans(token, scans)).rejects.toMatchObject({ status: 422 });
    expect(await countRows("scans")).toBe(0);
  });

  it("refuses a client scan id that belongs to another device", async () => {
    const event = await makeEvent();
    const { tickets } = await makeTickets(event, 2);
    const gateA = await device(event, "Gate A");
    const gateB = await device(event, "Gate B");
    const scan = offline(tickets[0].payload);

    expect(await results(gateA, [scan])).toEqual(["admitted"]);
    // Reusing the id with another ticket must not admit that ticket either.
    expect((await syncScans(gateB, [{ ...scan, payload: tickets[1].payload }])).results).toEqual([
      { client_scan_id: scan.client_scan_id, result: "invalid", ticket_id: null },
    ]);
    expect((await ticket(tickets[1].id)).status).toBe("valid");
    expect(await countRows("scans")).toBe(1);
  });
});
