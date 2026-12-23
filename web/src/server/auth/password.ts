import "server-only";
import { createHash, randomBytes, scrypt, type ScryptOptions, timingSafeEqual } from "node:crypto";

const COST = 2 ** 15;
const BLOCK = 8;
const PARALLEL = 3;
const KEY_BYTES = 32;
// scrypt needs 128 * N * r bytes (32 MiB here), just above Node's default ceiling.
const MAX_MEMORY = 128 * 1024 * 1024;
const FORMAT = /^scrypt\$(\d{1,6})\$(\d{1,2})\$(\d{1,2})\$([A-Za-z0-9_-]{22})\$([A-Za-z0-9_-]{43})$/;

const derive = (password: string, salt: Buffer, options: ScryptOptions): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    scrypt(password, salt, KEY_BYTES, { ...options, maxmem: MAX_MEMORY }, (error, key) => (error ? reject(error) : resolve(key)));
  });

/** "scrypt$N$r$p$salt$key": the cost travels with the hash, so it can be raised later. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, { N: COST, r: BLOCK, p: PARALLEL });
  return ["scrypt", COST, BLOCK, PARALLEL, salt.toString("base64url"), key.toString("base64url")].join("$");
}

async function matches(password: string, stored: string): Promise<boolean> {
  const parts = FORMAT.exec(stored);
  if (!parts) return false;
  const [N, r, p] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
  // A tampered row must not be able to make one sign-in arbitrarily expensive.
  if (N < 2 || N > 2 ** 17 || (N & (N - 1)) !== 0 || r < 1 || r > 8 || p < 1 || p > 8) return false;
  const key = await derive(password, Buffer.from(parts[4], "base64url"), { N, r, p });
  const expected = Buffer.from(parts[5], "base64url");
  return key.length === expected.length && timingSafeEqual(key, expected);
}

let dummy: Promise<string> | undefined;

/**
 * Pass null when there is no such account: the same work is still done, so
 * response time does not reveal which emails are registered.
 */
export async function verifyPassword(password: string, stored: string | null): Promise<boolean> {
  if (stored !== null) return matches(password, stored);
  dummy ??= hashPassword(randomBytes(16).toString("hex"));
  await matches(password, await dummy);
  return false;
}

/**
 * Whether the password is in a known breach. Only five characters of its SHA-1
 * leave the server. An outage must not stop sign-ups, so errors answer false.
 */
export async function isPwned(password: string): Promise<boolean> {
  const digest = createHash("sha1").update(password).digest("hex").toUpperCase();
  try {
    const response = await fetch(`https://api.pwnedpasswords.com/range/${digest.slice(0, 5)}`, {
      headers: { "Add-Padding": "true" },
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) return false;
    const suffix = digest.slice(5);
    // Padding rows have a count of zero.
    return (await response.text()).split("\n").some((row) => {
      const [found, count] = row.trim().split(":");
      return found === suffix && Number(count) > 0;
    });
  } catch {
    return false;
  }
}
