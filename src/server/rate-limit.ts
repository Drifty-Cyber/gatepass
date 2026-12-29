import "server-only";
import { hmac } from "@/server/crypto";
import { db, T } from "@/server/db/client";
import { sql } from "@/server/db/sql";
import { AppError } from "@/server/errors";

export type Limit = { name: string; key: string; max: number; seconds: number };

/**
 * Counts one hit against each limit in turn, and refuses with 429 at the first
 * that is over. Stopping there matters: list limits on the caller first, so one
 * caller's refused requests cannot use up a victim's account-wide allowance.
 *
 * The counters live in Postgres because serverless instances share nothing
 * else: a counter in memory would give every new instance a fresh allowance.
 * Each hit is one atomic upsert, committed on its own, so a request that fails
 * later still counts. Keys are HMACs: no emails or IPs are stored.
 */
export async function rateLimit(...limits: Limit[]): Promise<void> {
  for (const limit of limits) {
    const key = hmac("rate-limit", `${limit.name}|${limit.key}`);
    const row = await db.row<{ hits: number; wait: number }>(sql`
      INSERT INTO ${T.rate_limits} AS r (key, hits, expires_at)
      VALUES (${key}, 1, now() + make_interval(secs => ${limit.seconds}))
      ON CONFLICT (key) DO UPDATE SET
        hits = CASE WHEN r.expires_at <= now() THEN 1 ELSE least(r.hits + 1, 1000000) END,
        expires_at = CASE WHEN r.expires_at <= now() THEN excluded.expires_at ELSE r.expires_at END
      RETURNING hits, ceil(extract(epoch FROM expires_at - now()))::int AS wait`);
    if (row!.hits > limit.max) {
      throw new AppError(429, "Too many attempts. Please wait a moment and try again.", undefined, { retry_after: Math.max(row!.wait, 1) });
    }
  }
}

const MINUTE = 60;
const HOUR = 3600;
const DAY = 86400;
/** With no trustworthy address everyone shares one bucket, which fails safe. */
const ipKey = (ip: string | null) => ip ?? "unknown";

/** Every limit in the app, in one place. */
export const limits = {
  login: (email: string, ip: string | null): Limit[] => [
    { name: "login-ip", key: ipKey(ip), max: 30, seconds: MINUTE },
    { name: "login-pair", key: `${email}|${ipKey(ip)}`, max: 5, seconds: MINUTE },
    { name: "login-account", key: email, max: 30, seconds: HOUR },
  ],
  register: (ip: string | null): Limit[] => [{ name: "register-ip", key: ipKey(ip), max: 10, seconds: HOUR }],
  codeSend: (userId: number): Limit[] => [
    { name: "code-send", key: String(userId), max: 3, seconds: 10 * MINUTE },
    { name: "code-send-day", key: String(userId), max: 10, seconds: DAY },
  ],
  codeVerify: (userId: number, ip: string | null): Limit[] => [
    { name: "code-verify", key: String(userId), max: 10, seconds: MINUTE },
    { name: "code-verify-hour", key: String(userId), max: 30, seconds: HOUR },
    { name: "code-verify-ip", key: ipKey(ip), max: 30, seconds: MINUTE },
  ],
  account: (userId: number): Limit[] => [{ name: "account", key: String(userId), max: 120, seconds: MINUTE }],
  createEvent: (userId: number): Limit[] => [{ name: "event-create", key: String(userId), max: 30, seconds: HOUR }],
  refundRetry: (userId: number): Limit[] => [{ name: "refund-retry", key: String(userId), max: 10, seconds: HOUR }],
  invite: (userId: number): Limit[] => [{ name: "invite", key: String(userId), max: 30, seconds: HOUR }],
  inviteAccept: (userId: number): Limit[] => [{ name: "invite-accept", key: String(userId), max: 10, seconds: MINUTE }],
  deviceRegister: (userId: number): Limit[] => [{ name: "device-register", key: String(userId), max: 20, seconds: HOUR }],
  scan: (tokenId: number): Limit[] => [{ name: "scan", key: String(tokenId), max: 240, seconds: MINUTE }],
  checkout: (email: string, ip: string | null): Limit[] => [
    { name: "checkout-ip", key: ipKey(ip), max: 10, seconds: MINUTE },
    { name: "checkout-email", key: email, max: 5, seconds: MINUTE },
    // Free orders send mail to whatever address was typed.
    { name: "checkout-email-day", key: email, max: 30, seconds: DAY },
  ],
  orderAccess: (ip: string | null): Limit[] => [{ name: "order-access", key: ipKey(ip), max: 30, seconds: MINUTE }],
  webhook: (ip: string | null): Limit[] => [{ name: "webhook", key: ipKey(ip), max: 600, seconds: MINUTE }],
};
