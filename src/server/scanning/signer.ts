import "server-only";
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { decrypt, encrypt, randomString } from "@/server/crypto";
import { db, type Db, T } from "@/server/db/client";
import { sql } from "@/server/db/sql";

/**
 * Signs and checks the text inside ticket QR codes.
 *
 * Format: GP1.<ticket id>.<event id>.<key id>.<signature>
 *   - ticket id: the UUID's 16 bytes, base64url (22 chars)
 *   - signature: Ed25519 over everything before it, base64url (86 chars). The
 *     last character carries two bits, so only A, Q, g and w can end one. Any
 *     other would decode to the same signature: a second text for one ticket.
 *
 * Each event has its own key pair. Scanners get the public key so they can
 * reject forged tickets with no network; only the server can create valid
 * ones. A signature proves a ticket is genuine, not that it is unused: the
 * atomic status change at the gate does that.
 */
const VERSION = "GP1";
const PAYLOAD = /^GP1\.([A-Za-z0-9_-]{22})\.(\d{1,12})\.([a-z0-9]{10})\.([A-Za-z0-9_-]{85}[AQgw])$/;
const KEY_ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const SECRET_CONTEXT = "event_signing_keys.secret_key";
/** DER wrapper that turns a raw 32-byte Ed25519 seed into a PKCS#8 key. */
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

type KeyRow = { event_id: number; key_id: string; public_key: string; secret_key: string };

export type PublicSigningKey = { key_id: string; public_key: string };

async function keyFor(eventId: number, on: Db): Promise<KeyRow> {
  const find = () => on.row<KeyRow>(sql`SELECT event_id, key_id, public_key, secret_key FROM ${T.event_signing_keys} WHERE event_id = ${eventId}`);
  const existing = await find();
  if (existing) return existing;

  const pair = generateKeyPairSync("ed25519");
  const publicKey = Buffer.from(pair.publicKey.export({ format: "jwk" }).x!, "base64url");
  const seed = Buffer.from(pair.privateKey.export({ format: "jwk" }).d!, "base64url");
  // Stored as seed followed by public key, the layout libsodium uses.
  const secret = Buffer.concat([seed, publicKey]).toString("base64");
  // Two first uses can race to create the key; the unique index keeps one.
  await on.run(sql`
    INSERT INTO ${T.event_signing_keys} (event_id, key_id, public_key, secret_key)
    VALUES (${eventId}, ${randomString(10, KEY_ID_ALPHABET)}, ${publicKey.toString("base64")}, ${encrypt(secret, SECRET_CONTEXT)})
    ON CONFLICT DO NOTHING`);
  const created = await find();
  if (!created) throw new Error(`Could not create a signing key for event ${eventId}.`);
  return created;
}

export async function publicKeyFor(eventId: number, on: Db = db): Promise<PublicSigningKey> {
  const { key_id, public_key } = await keyFor(eventId, on);
  return { key_id, public_key };
}

/** QR texts for tickets of one event, in the order given. */
export async function payloadsFor(eventId: number, ticketIds: readonly string[], on: Db = db): Promise<string[]> {
  if (ticketIds.length === 0) return [];
  const key = await keyFor(eventId, on);
  const seed = Buffer.from(decrypt(key.secret_key, SECRET_CONTEXT), "base64").subarray(0, 32);
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: "der", type: "pkcs8" });
  return ticketIds.map((id) => {
    const message = [VERSION, encodeUuid(id), eventId, key.key_id].join(".");
    return `${message}.${sign(null, Buffer.from(message), privateKey).toString("base64url")}`;
  });
}

/** The ticket and event ids if the text is genuine, otherwise null. */
export async function verifyPayload(payload: string, on: Db = db): Promise<{ ticketId: string; eventId: number } | null> {
  const match = payload.length <= 200 ? PAYLOAD.exec(payload) : null;
  if (!match) return null;
  const [, ticketPart, eventPart, keyId, signaturePart] = match;

  const key = await on.row<KeyRow>(sql`SELECT event_id, key_id, public_key, secret_key FROM ${T.event_signing_keys} WHERE key_id = ${keyId}`);
  if (!key || String(key.event_id) !== eventPart) return null;

  const x = Buffer.from(key.public_key, "base64").toString("base64url");
  const publicKey = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x }, format: "jwk" });
  const message = [VERSION, ticketPart, eventPart, keyId].join(".");
  if (!verify(null, Buffer.from(message), publicKey, Buffer.from(signaturePart, "base64url"))) return null;

  return { ticketId: decodeUuid(ticketPart), eventId: key.event_id };
}

const encodeUuid = (uuid: string): string => Buffer.from(uuid.replaceAll("-", ""), "hex").toString("base64url");

function decodeUuid(encoded: string): string {
  const hex = Buffer.from(encoded, "base64url").toString("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}
