import "server-only";
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { config } from "@/server/config";

/** A separate key per purpose, so one use can never stand in for another. */
function derivedKey(purpose: string): Buffer {
  return Buffer.from(hkdfSync("sha256", config.appKey(), "gatepass", purpose, 32));
}

export const sha256 = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");

export const hmac = (purpose: string, value: string): string =>
  createHmac("sha256", derivedKey(`hmac:${purpose}`)).update(value).digest("hex");

/** Compares secrets without revealing, through timing, how much matched. */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(sha256(a));
  const right = Buffer.from(sha256(b));
  return timingSafeEqual(left, right);
}

export const randomHex = (bytes: number): string => randomBytes(bytes).toString("hex");

export function randomString(length: number, alphabet: string): string {
  let out = "";
  for (let i = 0; i < length; i++) out += alphabet[randomInt(alphabet.length)];
  return out;
}

export const sixDigitCode = (): string => String(randomInt(1_000_000)).padStart(6, "0");

/**
 * AES-256-GCM. `context` names the field and is authenticated, so ciphertext
 * copied from one column cannot be decrypted as another.
 */
export function encrypt(plain: string, context: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", derivedKey("encrypt"), iv);
  cipher.setAAD(Buffer.from(context));
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return `v1.${Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url")}`;
}

export function decrypt(value: string, context: string): string {
  const raw = Buffer.from(value.startsWith("v1.") ? value.slice(3) : "", "base64url");
  if (raw.length < 28) throw new Error("Cannot decrypt: unknown format.");
  const decipher = createDecipheriv("aes-256-gcm", derivedKey("encrypt"), raw.subarray(0, 12), { authTagLength: 16 });
  decipher.setAAD(Buffer.from(context));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
}
