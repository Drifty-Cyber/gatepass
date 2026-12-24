import { beforeEach, describe, expect, it, vi } from "vitest";
import { issueToken, requireUser } from "@/server/auth/sessions";
import { sha256 } from "@/server/crypto";
import { db, T } from "@/server/db/client";
import type { EventRow } from "@/server/db/rows";
import { identifier, sql } from "@/server/db/sql";
import { config } from "@/server/config";
import { statsChanged } from "@/server/live/broadcast";
import { limits, rateLimit } from "@/server/rate-limit";
import { registerDevice, requireDevice, scannerMe, signOutDevice } from "@/server/scanning/devices";
import { manifest } from "@/server/scanning/manifest";
import { scanTicket } from "@/server/scanning/scan";
import { publicKeyFor } from "@/server/scanning/signer";
import { syncScans } from "@/server/scanning/sync";
import { countRows, fresh, hours, makeEvent, makeStaff, makeTickets, makeUser } from "./support/factories";

vi.mock("@/server/live/broadcast", () => ({ statsChanged: vi.fn() }));
beforeEach(() => vi.mocked(statsChanged).mockClear());
/** Issuing tickets also reports, by order id; these are the gate's own reports. */
const gateCalls = () => vi.mocked(statsChanged).mock.calls.map(([target]) => target).filter((target) => "eventId" in target);

const session = async (userId: number) =>
  (await issueToken(db, { userId, name: "web", ability: "*", expiresAt: hours(1) })).token;
const staff = async (event: EventRow) => {
  const user = await makeUser();
  await makeStaff(event, user, "scanner");
  return user;
};
const device = async (event: EventRow, userId = event.organiser_id, name = "Gate A") =>
  (await registerDevice(await session(userId), event.id, { name })).token;
const scanResults = async () => (await db.rows<{ result: string }>(sql`SELECT result FROM ${T.scans} ORDER BY id`)).map((s) => s.result);
const admitted = async () => (await db.row<{ n: number }>(sql`SELECT count(*) AS n FROM ${T.tickets} WHERE status = 'used'`))!.n;

describe("scanner devices", () => {
  it("gives staff a narrow device token that expires after the event", async () => {
    const event = await makeEvent();
    const scanner = await staff(event);
    const response = await registerDevice(await session(scanner.id), event.id, { name: "  Gate A  " });

    const [tokenId, secret] = response.token.split("|");
    const row = await fresh<{ ability: string; expires_at: Date; token_hash: string }>("auth_tokens", Number(tokenId));
    expect(row.ability).toBe(`scan:${event.id}`);
    expect(row.expires_at.getTime()).toBe(event.ends_at.getTime() + 12 * 3_600_000);
    expect(row.token_hash).toBe(sha256(secret));
    expect(response.device).toEqual({ id: expect.any(Number), name: "Gate A" });
    expect(response.expires_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00$/);
    expect(response.event).toMatchObject({ id: event.id, title: "Test Event", venue_name: "Test Hall", timezone: "Africa/Lagos" });
    expect(response.signing_key).toEqual({ ...(await publicKeyFor(event.id)), algorithm: "Ed25519" });
  });

  it("refuses people without a role, unconfirmed accounts, drafts and finished events", async () => {
    const event = await makeEvent();
    const draft = await makeEvent({ status: "draft" });
    const finished = await makeEvent({ starts_at: hours(-72), ends_at: hours(-48) });
    const unconfirmed = await makeUser({ email_verified_at: null });
    await makeStaff(event, unconfirmed, "scanner");
    const stranger = await session((await makeUser()).id);

    await expect(registerDevice(stranger, event.id, { name: "X" })).rejects.toMatchObject({ status: 404 });
    await expect(registerDevice(stranger, 999_999, { name: "X" })).rejects.toMatchObject({ status: 404 });
    await expect(registerDevice(stranger, "1 OR 1=1", { name: "X" })).rejects.toMatchObject({ status: 404 });
    await expect(registerDevice("nonsense", event.id, { name: "X" })).rejects.toMatchObject({ status: 401 });
    await expect(registerDevice(await session(unconfirmed.id), event.id, { name: "X" })).rejects.toMatchObject({ status: 403, code: "email_unverified" });
    await expect(registerDevice(await session(draft.organiser_id), draft.id, { name: "X" })).rejects.toMatchObject({ status: 422 });
    await expect(registerDevice(await session(finished.organiser_id), finished.id, { name: "X" })).rejects.toMatchObject({ status: 422 });
    const owner = await session(event.organiser_id);
    for (const input of [{}, null, { name: "" }, { name: "x".repeat(61) }, { name: "a\nb" }]) {
      await expect(registerDevice(owner, event.id, input)).rejects.toMatchObject({ status: 422 });
    }
    expect(await countRows("scanner_devices")).toBe(0);
  });

  it("allows five active devices, even when ten register at once", async () => {
    const event = await makeEvent();
    const token = await session(event.organiser_id);
    const results = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => registerDevice(token, event.id, { name: `Gate ${i}` })));

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(5);
    for (const r of results) if (r.status === "rejected") expect(r.reason).toMatchObject({ status: 422 });
    expect(await countRows("scanner_devices")).toBe(5);
    // Only the sessions and the five devices: a refused attempt leaves no token behind.
    expect(await countRows("auth_tokens")).toBe(6);

    await signOutDevice((results.find((r) => r.status === "fulfilled") as PromiseFulfilledResult<{ token: string }>).value.token);
    await expect(registerDevice(token, event.id, { name: "Again" })).resolves.toBeTruthy();
  });

  it("limits how often one person can register", async () => {
    const event = await makeEvent();
    const token = await session(event.organiser_id);
    for (let i = 0; i < 20; i++) await registerDevice(token, event.id, { name: "Gate" }).catch(() => null);

    await expect(registerDevice(token, event.id, { name: "Gate" })).rejects.toMatchObject({ status: 429 });
  });

  it("keeps session tokens and device tokens apart", async () => {
    const event = await makeEvent();
    const login = await session(event.organiser_id);
    const token = await device(event);
    const refused = { status: 403, code: "device_not_registered" };

    await expect(scanTicket(login, "x")).rejects.toMatchObject(refused);
    await expect(manifest(login, null)).rejects.toMatchObject(refused);
    await expect(scannerMe(login)).rejects.toMatchObject(refused);
    await expect(syncScans(login, [])).rejects.toMatchObject(refused);
    await expect(signOutDevice(login)).rejects.toMatchObject(refused);
    await expect(requireUser(token)).rejects.toMatchObject({ status: 401 });
    await expect(registerDevice(token, event.id, { name: "Another" })).rejects.toMatchObject({ status: 401 });
  });

  it("refuses unknown, altered and expired tokens", async () => {
    const event = await makeEvent();
    const token = await device(event);
    const altered = token.slice(0, -1) + (token.endsWith("a") ? "b" : "a");

    for (const bad of [undefined, null, 42, "", "1|short", altered]) {
      await expect(requireDevice(bad)).rejects.toMatchObject({ status: 401 });
    }
    await db.run(sql`UPDATE ${T.auth_tokens} SET expires_at = now() - interval '1 second'`);
    await expect(scanTicket(token, "x")).rejects.toMatchObject({ status: 401 });
  });

  it("refuses a revoked device and a token moved to another event", async () => {
    const event = await makeEvent();
    const other = await makeEvent({ organiser_id: event.organiser_id });
    const revoked = await device(event);
    const moved = await device(event, event.organiser_id, "Gate B");
    const { device: first } = await requireDevice(revoked);
    const { device: second } = await requireDevice(moved);

    await db.run(sql`UPDATE ${T.scanner_devices} SET revoked_at = now() WHERE id = ${first.id}`);
    await db.run(sql`UPDATE ${T.scanner_devices} SET event_id = ${other.id} WHERE id = ${second.id}`);

    for (const token of [revoked, moved]) {
      await expect(scanTicket(token, "x")).rejects.toMatchObject({ status: 403, code: "device_not_registered" });
    }
  });

  it("re-checks the role on every call", async () => {
    const event = await makeEvent();
    const { tickets } = await makeTickets(event);
    const scanner = await staff(event);
    const token = await device(event, scanner.id);
    await db.run(sql`DELETE FROM ${T.event_staff} WHERE user_id = ${scanner.id}`);

    const refused = { status: 403, code: "not_staff" };
    await expect(scanTicket(token, tickets[0].payload)).rejects.toMatchObject(refused);
    await expect(manifest(token, null)).rejects.toMatchObject(refused);
    await expect(syncScans(token, [])).rejects.toMatchObject(refused);
    expect(await admitted()).toBe(0);
  });

  it("limits scans per device and records when it was last seen", async () => {
    const event = await makeEvent();
    const token = await device(event);
    const { tokenId, device: row } = await requireDevice(token);
    expect((await fresh<{ last_seen_at: Date }>("scanner_devices", row.id)).last_seen_at).not.toBeNull();

    for (let i = 0; i < 239; i++) await rateLimit(...limits.scan(tokenId));
    await expect(scanTicket(token, "x")).rejects.toMatchObject({ status: 429 });
  });

  it("lets a device sign itself out", async () => {
    const event = await makeEvent();
    const token = await device(event);

    expect(await signOutDevice(token)).toEqual({ status: "signed_out" });
    await expect(scanTicket(token, "x")).rejects.toMatchObject({ status: 401 });
    expect((await db.row<{ revoked_at: Date }>(sql`SELECT revoked_at FROM ${T.scanner_devices}`))!.revoked_at).not.toBeNull();
  });
});

describe("scanning at the gate", () => {
  it("admits a ticket once and reports who scanned it first", async () => {
    const event = await makeEvent();
    const { tickets } = await makeTickets(event);
    const gateA = await device(event, (await staff(event)).id, "Gate A");
    const gateB = await device(event, (await staff(event)).id, "Gate B");

    expect(await scanTicket(gateA, `  ${tickets[0].payload}\n`)).toEqual({
      result: "admitted",
      message: "Admit one.",
      ticket: { type: "Regular", holder: "Chidi Goodluck" },
      used_at: null,
      used_by: null,
    });
    expect(gateCalls()).toEqual([{ eventId: event.id }]);

    expect(await scanTicket(gateB, tickets[0].payload)).toMatchObject({
      result: "already_used",
      message: "Already used.",
      used_by: "Gate A",
      used_at: expect.stringMatching(/\+00:00$/),
    });
    expect(gateCalls()).toHaveLength(1);
    expect(await scanResults()).toEqual(["admitted", "already_used"]);
  });

  it("admits once when many gates scan at the same instant", async () => {
    const event = await makeEvent();
    const { tickets } = await makeTickets(event);
    const tokens = [await device(event), await device(event), await device(event)];
    const results = await Promise.all(Array.from({ length: 9 }, (_, i) => scanTicket(tokens[i % 3], tickets[0].payload)));

    expect(results.filter((r) => r.result === "admitted")).toHaveLength(1);
    expect(results.filter((r) => r.result === "already_used")).toHaveLength(8);
    expect(await countRows("scans")).toBe(9);
    expect(gateCalls()).toHaveLength(1);
  });

  it("does not admit when the scan cannot be recorded", async () => {
    const event = await makeEvent();
    const { tickets } = await makeTickets(event);
    const token = await device(event);
    const fail = identifier(config.schema(), "refuse_scans");
    await db.run(sql`CREATE OR REPLACE FUNCTION ${fail}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'disk full'; END $$`);
    await db.run(sql`CREATE TRIGGER refuse_scans BEFORE INSERT ON ${T.scans} FOR EACH ROW EXECUTE FUNCTION ${fail}()`);
    try {
      await expect(scanTicket(token, tickets[0].payload)).rejects.toThrow("disk full");
      await expect(
        syncScans(token, [
          { client_scan_id: crypto.randomUUID(), payload: tickets[0].payload, scanned_at: new Date().toISOString(), offline_result: "admitted" },
        ]),
      ).rejects.toThrow("disk full");
    } finally {
      await db.run(sql`DROP TRIGGER refuse_scans ON ${T.scans}`);
      await db.run(sql`DROP FUNCTION ${fail}()`);
    }
    expect(await admitted()).toBe(0);
    expect(gateCalls()).toEqual([]);
  });

  it("rejects forged and tampered codes and tickets for other events", async () => {
    const event = await makeEvent();
    const other = await makeEvent();
    const { tickets: foreign } = await makeTickets(other);
    const { tickets } = await makeTickets(event);
    const token = await device(event);
    const parts = tickets[0].payload.split(".");
    const tampered = [...parts.slice(0, 4), "B".repeat(86)].join(".");
    const relabelled = foreign[0].payload.split(".").map((p, i) => (i === 2 ? String(event.id) : p)).join(".");

    for (const payload of [`GP1.${"A".repeat(22)}.${event.id}.abcdefghij.${"B".repeat(86)}`, tampered, relabelled, "'; DROP TABLE tickets; --"]) {
      expect(await scanTicket(token, payload)).toMatchObject({ result: "invalid", ticket: null });
    }
    expect(await scanTicket(token, foreign[0].payload)).toEqual({
      result: "wrong_event",
      message: "This ticket is for a different event.",
      ticket: null,
      used_at: null,
      used_by: null,
    });
    for (const payload of [undefined, 7, "", "   ", "x".repeat(501)]) {
      await expect(scanTicket(token, payload)).rejects.toMatchObject({ status: 422 });
    }
    expect(await admitted()).toBe(0);
    expect(gateCalls()).toEqual([]);
  });

  it("refuses void tickets and cancelled events", async () => {
    const event = await makeEvent();
    const { tickets } = await makeTickets(event, 2);
    await db.run(sql`UPDATE ${T.tickets} SET status = 'void' WHERE id = ${tickets[0].id}`);
    const token = await device(event);

    expect(await scanTicket(token, tickets[0].payload)).toMatchObject({ result: "void", message: "This ticket has been cancelled." });
    await db.run(sql`UPDATE ${T.events} SET status = 'cancelled' WHERE id = ${event.id}`);
    expect(await scanTicket(token, tickets[1].payload)).toMatchObject({ result: "event_cancelled", ticket: null });
    expect((await fresh<{ status: string }>("tickets", tickets[1].id)).status).toBe("valid");
  });

  it("reports live counts to the scanner", async () => {
    const event = await makeEvent();
    const { tickets } = await makeTickets(event, 3);
    const token = await device(event);
    await scanTicket(token, tickets[0].payload);

    expect(await scannerMe(token)).toMatchObject({
      device: { name: "Gate A" },
      event: { id: event.id },
      stats: { admitted: 1, issued: 3, scanned_by_this_device: 1 },
    });
  });
});
