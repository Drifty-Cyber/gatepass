import "server-only";
import { z } from "zod";
import type { Me } from "@/lib/types";
import { hashPassword, isPwned, verifyPassword } from "@/server/auth/password";
import { findSession, issueToken, requireUser, revokeToken } from "@/server/auth/sessions";
import { config, isProduction } from "@/server/config";
import { encrypt, hmac, safeEqual, sixDigitCode } from "@/server/crypto";
import { db, isUniqueViolation, T, transaction, type Tx } from "@/server/db/client";
import type { UserRow } from "@/server/db/rows";
import { sql } from "@/server/db/sql";
import { AppError, invalid } from "@/server/errors";
import { CODE_TTL_MINUTES, JOB_SECRET } from "@/server/jobs/handlers";
import { enqueue, runJobsAfterResponse } from "@/server/jobs/queue";
import { limits, rateLimit } from "@/server/rate-limit";
import { email, line, parse } from "@/server/validate";

export type SignedIn = { token: string; expiresAt: string; user: Me };

const MAX_CODE_ATTEMPTS = 5;
const EMAIL_TAKEN = "The email has already been taken.";

const deviceName = line("a device name", 1, 100).default("gatepass-web");
const characters = (value: string) => [...value].length;

const registration = z.object({
  name: line("your name", 1, 120),
  email,
  password: z
    .string({ error: "Enter a password." })
    .max(128, "Use at most 128 characters for your password.")
    .refine((v) => characters(v) >= 10, "Use at least 10 characters for your password.")
    .refine((v) => /\p{L}/u.test(v) && /\p{N}/u.test(v), "Use at least one letter and one number in your password."),
  device_name: deviceName,
});

const credentials = z.object({
  email,
  password: z.string({ error: "Enter your password." }).min(1, "Enter your password.").max(128, "That password is too long."),
  device_name: deviceName,
});

const codeInput = z.object({
  code: z.string({ error: "Enter the code." }).trim().regex(/^\d{6}$/, "Enter the six digit code."),
});

const asMe = (user: Pick<UserRow, "id" | "name" | "email" | "email_verified_at">): Me => ({
  id: user.id,
  name: user.name,
  email: user.email,
  email_verified: user.email_verified_at !== null,
});

async function signIn(on: Parameters<typeof issueToken>[0], user: UserRow, device: string): Promise<SignedIn> {
  const expiresAt = new Date(Date.now() + config.sessionMinutes() * 60_000);
  const { token } = await issueToken(on, { userId: user.id, name: device, ability: "*", expiresAt });
  return { token, expiresAt: expiresAt.toISOString(), user: asMe(user) };
}

const codeHash = (userId: number, code: string) => hmac("email-code", `${userId}|${code}`);

/** The caller holds the users row (or has just inserted it), so only one code stays live. */
async function createCode(tx: Tx, userId: number): Promise<void> {
  const code = sixDigitCode();
  await tx.run(sql`UPDATE ${T.email_verification_codes} SET consumed_at = now() WHERE user_id = ${userId} AND consumed_at IS NULL`);
  const row = await tx.row<{ id: number }>(sql`
    INSERT INTO ${T.email_verification_codes} (user_id, code_hash, expires_at)
    VALUES (${userId}, ${codeHash(userId, code)}, now() + make_interval(mins => ${CODE_TTL_MINUTES})) RETURNING id`);
  await enqueue(tx, "mail.code", { user_id: userId, code_id: row!.id, secret: encrypt(code, JOB_SECRET) });
}

export async function register(input: unknown, ip: string | null): Promise<SignedIn> {
  await rateLimit(...limits.register(ip));

  // A taken email is reported together with the other field errors.
  const errors: Record<string, string[]> = {};
  let data: z.output<typeof registration> | undefined;
  try {
    data = parse(registration, input);
  } catch (error) {
    if (!(error instanceof AppError) || !error.fieldErrors) throw error;
    Object.assign(errors, error.fieldErrors);
  }
  const address = email.safeParse((input as { email?: unknown } | null)?.email);
  if (address.success && (await db.row(sql`SELECT 1 AS taken FROM ${T.users} WHERE email = ${address.data}`))) {
    errors.email = [EMAIL_TAKEN];
  }
  if (data && isProduction() && (await isPwned(data.password))) {
    errors.password = ["This password has appeared in a data leak. Choose a different one."];
  }
  if (!data || Object.keys(errors).length > 0) throw invalid(errors);

  const { name, device_name } = data;
  const hash = await hashPassword(data.password);
  let signedIn: SignedIn;
  try {
    signedIn = await transaction(async (tx) => {
      const user = await tx.row<UserRow>(sql`
        INSERT INTO ${T.users} (name, email, password) VALUES (${name}, ${data.email}, ${hash}) RETURNING *`);
      await createCode(tx, user!.id);
      return signIn(tx, user!, device_name);
    });
  } catch (error) {
    // Another request registered this address between the check and the insert.
    if (isUniqueViolation(error, "users_email_key")) throw invalid({ email: [EMAIL_TAKEN] });
    throw error;
  }
  runJobsAfterResponse();
  return signedIn;
}

export async function login(input: unknown, ip: string | null): Promise<SignedIn> {
  // Counted before validation, so malformed attempts are limited too.
  const raw = (input as { email?: unknown } | null)?.email;
  await rateLimit(...limits.login(typeof raw === "string" ? raw.trim().toLowerCase().slice(0, 254) : "", ip));

  const data = parse(credentials, input);
  const user = await db.row<UserRow>(sql`SELECT * FROM ${T.users} WHERE email = ${data.email}`);
  const passwordOk = await verifyPassword(data.password, user?.password ?? null);
  if (!user || !passwordOk) throw invalid({ email: ["These credentials do not match our records."] });
  return signIn(db, user, data.device_name);
}

export async function logout(token: string): Promise<void> {
  const session = await findSession(token);
  if (session) await revokeToken(session.tokenId);
}

export async function me(token: string): Promise<Me> {
  return asMe((await requireUser(token)).user);
}

/** Holds the user's row, so parallel sends and checks run one at a time. */
const lockUser = (tx: Tx, userId: number) =>
  tx.row<{ email_verified_at: Date | null }>(sql`SELECT email_verified_at FROM ${T.users} WHERE id = ${userId} FOR NO KEY UPDATE`);

export async function sendCode(token: string): Promise<{ status: "sent" | "already_verified" }> {
  const { user } = await requireUser(token);
  await rateLimit(...limits.codeSend(user.id));

  const status = await transaction(async (tx) => {
    if ((await lockUser(tx, user.id))?.email_verified_at) return "already_verified" as const;
    await createCode(tx, user.id);
    return "sent" as const;
  });
  if (status === "sent") runJobsAfterResponse();
  return { status };
}

export async function verifyCode(token: string, input: unknown, ip: string | null): Promise<{ status: "verified" | "already_verified" }> {
  const { user } = await requireUser(token);
  await rateLimit(...limits.codeVerify(user.id, ip));
  const { code } = parse(codeInput, input);

  // Refusals are returned, not thrown: throwing would roll back the attempt count.
  const outcome = await transaction(async (tx) => {
    if ((await lockUser(tx, user.id))?.email_verified_at) return "already_verified" as const;
    const row = await tx.row<{ id: number; code_hash: string; attempts: number; expired: boolean }>(sql`
      SELECT id, code_hash, attempts, expires_at <= now() AS expired FROM ${T.email_verification_codes}
      WHERE user_id = ${user.id} AND consumed_at IS NULL ORDER BY id DESC LIMIT 1 FOR UPDATE`);
    if (!row || row.expired) return "expired" as const;
    if (row.attempts >= MAX_CODE_ATTEMPTS) return "locked" as const;
    if (!safeEqual(row.code_hash, codeHash(user.id, code))) {
      await tx.run(sql`UPDATE ${T.email_verification_codes} SET attempts = attempts + 1 WHERE id = ${row.id}`);
      return row.attempts + 1 >= MAX_CODE_ATTEMPTS ? ("locked" as const) : ("invalid" as const);
    }
    await tx.run(sql`UPDATE ${T.email_verification_codes} SET consumed_at = now() WHERE id = ${row.id}`);
    await tx.run(sql`UPDATE ${T.users} SET email_verified_at = now(), updated_at = now() WHERE id = ${user.id}`);
    return "verified" as const;
  });

  if (outcome === "invalid") throw new AppError(422, "That code is not right.", "code_invalid");
  if (outcome === "locked") throw new AppError(429, "Too many wrong codes. Request a new one.", "code_locked");
  if (outcome === "expired") throw new AppError(422, "That code has expired. Request a new one.", "code_expired");
  return { status: outcome };
}
