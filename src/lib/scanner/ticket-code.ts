import * as ed from "@noble/ed25519";

/**
 * Checks a ticket QR code on the phone, with no network.
 *
 * Mirrors src/server/scanning/signer.ts: GP1.<ticket id>.<event id>.<key id>.<signature>,
 * where the signature is Ed25519 over everything before it. Only the server
 * holds the private key, so a valid signature means the server issued this code.
 * It ends in A, Q, g or w, as every real one does (see signer.ts).
 */
const PAYLOAD_PATTERN = /^GP1\.([A-Za-z0-9_-]{22})\.(\d{1,12})\.([a-z0-9]{10})\.([A-Za-z0-9_-]{85}[AQgw])$/;

export type SigningKey = { keyId: string; publicKey: string };

export type CodeCheck =
  | { ok: true; ticketId: string }
  | { ok: false; reason: "invalid" | "wrong_event" };

export async function checkTicketCode(payload: string, eventId: number, key: SigningKey): Promise<CodeCheck> {
  const match = PAYLOAD_PATTERN.exec(payload.trim());
  if (!match) {
    return { ok: false, reason: "invalid" };
  }

  const [, ticketPart, eventPart, keyId, signaturePart] = match;

  // A genuine code for another event is still the wrong event at this gate.
  if (Number(eventPart) !== eventId) {
    return { ok: false, reason: "wrong_event" };
  }
  if (keyId !== key.keyId) {
    return { ok: false, reason: "invalid" };
  }

  const signature = base64urlToBytes(signaturePart);
  const publicKey = base64ToBytes(key.publicKey);
  const ticketBytes = base64urlToBytes(ticketPart);
  if (!signature || signature.length !== 64 || !publicKey || publicKey.length !== 32 || !ticketBytes || ticketBytes.length !== 16) {
    return { ok: false, reason: "invalid" };
  }

  const message = new TextEncoder().encode(`GP1.${ticketPart}.${eventPart}.${keyId}`);
  const valid = await ed.verifyAsync(signature, message, publicKey).catch(() => false);

  return valid ? { ok: true, ticketId: bytesToUuid(ticketBytes) } : { ok: false, reason: "invalid" };
}

function base64ToBytes(value: string): Uint8Array | null {
  try {
    const binary = atob(value);
    return Uint8Array.from(binary, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

function base64urlToBytes(value: string): Uint8Array | null {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  return base64ToBytes(padded);
}

function bytesToUuid(bytes: Uint8Array): string {
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
