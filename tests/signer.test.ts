import { describe, expect, it } from "vitest";
import { checkTicketCode } from "@/lib/scanner/ticket-code";
import { decrypt } from "@/server/crypto";
import { db, T } from "@/server/db/client";
import { sql } from "@/server/db/sql";
import { payloadsFor, publicKeyFor, verifyPayload } from "@/server/scanning/signer";
import { countRows, makeEvent, makeTickets } from "./support/factories";

const keyOf = async (eventId: number) =>
  (await db.row<{ key_id: string; secret_key: string; public_key: string }>(sql`
    SELECT key_id, secret_key, public_key FROM ${T.event_signing_keys} WHERE event_id = ${eventId}`))!;

/** What the phone would be given. */
const phoneKey = async (eventId: number) => {
  const key = await publicKeyFor(eventId);
  return { keyId: key.key_id, publicKey: key.public_key };
};

describe("ticket signatures", () => {
  it("makes codes the browser accepts, with the expected shape", async () => {
    const event = await makeEvent();
    const { tickets } = await makeTickets(event, 3);

    for (const ticket of tickets) {
      expect(ticket.payload).toMatch(/^GP1\.[A-Za-z0-9_-]{22}\.\d+\.[a-z0-9]{10}\.[A-Za-z0-9_-]{86}$/);
      const [, ticketPart, , keyId, signature] = ticket.payload.split(".");
      expect([ticketPart.length, keyId.length, signature.length]).toEqual([22, 10, 86]);
      expect(await checkTicketCode(ticket.payload, event.id, await phoneKey(event.id))).toEqual({ ok: true, ticketId: ticket.id });
      expect(await verifyPayload(ticket.payload)).toEqual({ ticketId: ticket.id, eventId: event.id });
    }
  });

  it("rejects any change, on the server and on the phone", async () => {
    const event = await makeEvent();
    const { tickets } = await makeTickets(event);
    const parts = tickets[0].payload.split(".");
    const flip = (value: string) => (value[0] === "A" ? "B" : "A") + value.slice(1);
    const change = (index: number, value: string) => parts.map((part, i) => (i === index ? value : part)).join(".");
    const forged = [
      change(1, flip(parts[1])),
      change(2, String(event.id + 1)),
      change(3, "abcdefghij"),
      change(4, flip(parts[4])),
      change(4, "A".repeat(86)),
      "not a ticket",
      "x".repeat(5000),
    ];
    const key = await phoneKey(event.id);

    for (const payload of forged) {
      expect(await verifyPayload(payload)).toBeNull();
      expect((await checkTicketCode(payload, event.id, key)).ok).toBe(false);
    }
  });

  it("accepts one spelling of a signature, on the server and on the phone", async () => {
    const event = await makeEvent();
    const { tickets } = await makeTickets(event, 20);
    const key = await phoneKey(event.id);
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

    for (const { payload } of tickets) expect(payload).toMatch(/[AQgw]$/);
    const { payload } = tickets[0];
    const bytes = (text: string) => Buffer.from(text.split(".")[4], "base64url").toString("hex");
    const others = [...alphabet].map((last) => payload.slice(0, -1) + last).filter((text) => text !== payload && bytes(text) === bytes(payload));
    expect(others).toHaveLength(15);
    for (const text of others) {
      expect(await verifyPayload(text)).toBeNull();
      expect((await checkTicketCode(text, event.id, key)).ok).toBe(false);
    }
  });

  it("uses a separate key for each event", async () => {
    const a = await makeEvent();
    const b = await makeEvent();
    const { tickets } = await makeTickets(a);
    const keyB = await publicKeyFor(b.id);
    const parts = tickets[0].payload.split(".");
    parts[2] = String(b.id);
    parts[3] = keyB.key_id;

    expect(await verifyPayload(parts.join("."))).toBeNull();
    expect((await checkTicketCode(parts.join("."), b.id, await phoneKey(b.id))).ok).toBe(false);
  });

  it("stores the private key encrypted and never hands it out", async () => {
    const event = await makeEvent();
    const shared = await publicKeyFor(event.id);
    const stored = await keyOf(event.id);

    expect(Object.keys(shared).sort()).toEqual(["key_id", "public_key"]);
    expect(stored.secret_key).toMatch(/^v1\./);
    const secret = Buffer.from(decrypt(stored.secret_key, "event_signing_keys.secret_key"), "base64");
    expect(secret).toHaveLength(64);
    expect(secret.subarray(32).toString("base64")).toBe(stored.public_key);
    expect(stored.secret_key).not.toContain(secret.toString("base64"));
  });

  it("creates one key when ten first uses race", async () => {
    const event = await makeEvent();
    const ticketId = "00000000-0000-4000-8000-000000000001";
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => (i % 2 ? publicKeyFor(event.id) : payloadsFor(event.id, [ticketId]).then(() => publicKeyFor(event.id)))),
    );

    expect(await countRows("event_signing_keys")).toBe(1);
    expect(new Set(results.map((key) => key.key_id)).size).toBe(1);
  });
});
