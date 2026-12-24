import "server-only";
import { cache } from "react";
import { randomString, safeEqual, sha256 } from "@/server/crypto";
import { db, type Db, T } from "@/server/db/client";
import type { UserRow } from "@/server/db/rows";
import { sql } from "@/server/db/sql";
import { AppError, unauthenticated } from "@/server/errors";
import { limits, rateLimit } from "@/server/rate-limit";

/** "<row id>|<secret>", as before, so the cookie checks in lib/session.ts still hold. */
const TOKEN = /^(\d{1,15})\|([A-Za-z0-9]{48})$/;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

export type Ability = "*" | `scan:${number}`;
export type Session = { tokenId: number; ability: Ability; user: UserRow };

/** Creates a token. Only its hash is stored, so this is the one time it can be read. */
export async function issueToken(
  on: Db,
  input: { userId: number; name: string; ability: Ability; expiresAt: Date },
): Promise<{ id: number; token: string }> {
  const secret = randomString(48, ALPHABET);
  const row = await on.row<{ id: number }>(sql`
    INSERT INTO ${T.auth_tokens} (user_id, name, token_hash, ability, expires_at)
    VALUES (${input.userId}, ${input.name}, ${sha256(secret)}, ${input.ability}, ${input.expiresAt}) RETURNING id`);
  return { id: row!.id, token: `${row!.id}|${secret}` };
}

/** The live session behind a token, or null. Does not check what it may do. */
export async function findSession(token: unknown): Promise<Session | null> {
  const match = typeof token === "string" ? TOKEN.exec(token) : null;
  if (!match) return null;
  const row = await db.row<UserRow & { token_hash: string; ability: Ability }>(sql`
    SELECT u.*, t.token_hash, t.ability FROM ${T.auth_tokens} t JOIN ${T.users} u ON u.id = t.user_id
    WHERE t.id = ${Number(match[1])} AND t.expires_at > now()`);
  if (!row || !safeEqual(row.token_hash, sha256(match[2]))) return null;
  const { token_hash: _hash, ability, ...user } = row;
  return { tokenId: Number(match[1]), ability, user };
}

/**
 * The signed-in person, or 401. A scanner device token is refused here: it can
 * scan for one event and nothing else.
 *
 * A page asks many services, and each one checks the session. React's cache()
 * makes that one check and one hit on the account's limit per page render. It
 * lives only as long as that render, so nothing is shared between requests or
 * people. Actions and route handlers are not renders: there every call counts.
 * A full page load is rendered twice, the second time for Next's prefetch
 * cache; pages call connection() first, which ends that one before it gets here.
 * Roles are not remembered; each service still checks those itself.
 */
export const requireUser = cache(async (token: unknown): Promise<Session> => {
  const session = await findSession(token);
  if (!session || session.ability !== "*") throw unauthenticated();
  await rateLimit(...limits.account(session.user.id));
  return session;
});

/**
 * Creating things and granting access need a confirmed email, which stops
 * someone registering with another person's address and using it.
 */
export function requireVerified(user: UserRow): void {
  if (!user.email_verified_at) throw new AppError(403, "Confirm your email address first.", "email_unverified");
}

export const revokeToken = (tokenId: number, on: Db = db): Promise<number> => on.run(sql`DELETE FROM ${T.auth_tokens} WHERE id = ${tokenId}`);
