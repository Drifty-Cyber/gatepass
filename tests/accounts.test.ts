import { describe, expect, it, vi } from "vitest";
import { countRows, fresh, hours, jobsOf, makeDevice, makeEvent, makeUser } from "./support/factories";
import { login, logout, me, register, sendCode, verifyCode } from "@/server/auth/accounts";
import { hashPassword, isPwned, verifyPassword } from "@/server/auth/password";
import { issueToken } from "@/server/auth/sessions";
import { decrypt } from "@/server/crypto";
import { db, T } from "@/server/db/client";
import { sql } from "@/server/db/sql";
import { createEvent } from "@/server/events/events";
import { acceptInvitation } from "@/server/events/staff";
import { JOB_SECRET } from "@/server/jobs/handlers";

const PASSWORD = "correct-horse-42";
const IP = "10.0.0.1";
const signUp = (values: Record<string, unknown> = {}) =>
  register({ name: "Ada Organiser", email: "Ada@Example.com", password: PASSWORD, device_name: "web", ...values }, IP);

async function lastCode(): Promise<string> {
  const jobs = await jobsOf("mail.code");
  return decrypt(String(jobs.at(-1)!.payload.secret), JOB_SECRET);
}
const wrongFor = (code: string) => (code === "000000" ? "111111" : "000000");

async function unverified() {
  const user = await makeUser({ email_verified_at: null });
  const { token } = await issueToken(db, { userId: user.id, name: "web", ability: "*", expiresAt: hours(1) });
  return { user, token };
}
const verified = async (userId: number) => (await fresh<{ email_verified_at: Date | null }>("users", userId)).email_verified_at !== null;

describe("passwords", () => {
  it("hashes with a fresh salt and checks in constant format", async () => {
    const stored = await hashPassword(PASSWORD);
    expect(stored).toMatch(/^scrypt\$32768\$8\$3\$/);
    expect(await hashPassword(PASSWORD)).not.toBe(stored);
    expect(await verifyPassword(PASSWORD, stored)).toBe(true);
    expect(await verifyPassword("correct-horse-43", stored)).toBe(false);
  });

  it("answers false, not an error, for a damaged or hostile stored value", async () => {
    const good = await hashPassword(PASSWORD);
    for (const stored of ["!", "", "scrypt$", good.slice(0, -2), good.replace("32768", "999999"), good.replace("32768", "3000"), good.replace("$8$", "$99$")]) {
      expect(await verifyPassword(PASSWORD, stored)).toBe(false);
    }
    expect(await verifyPassword(PASSWORD, null)).toBe(false);
  });

  it("asks the breach service for a prefix only, and fails open", async () => {
    // SHA-1 of "password" is 5BAA61E4C9B93F3F0682250B6CF8331B7EE68FD8.
    const breached = vi.fn(async () => new Response("1E4C9B93F3F0682250B6CF8331B7EE68FD8:42\r\nABC:0"));
    vi.stubGlobal("fetch", breached);
    expect(await isPwned("password")).toBe(true);
    expect(String((breached.mock.calls[0] as unknown[])[0])).toBe("https://api.pwnedpasswords.com/range/5BAA6");
    expect(await isPwned("something else 1")).toBe(false);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("down"); }));
    expect(await isPwned("password")).toBe(false);
  });
});

describe("registering and signing in", () => {
  it("creates the account, an expiring session and a code job", async () => {
    const result = await signUp();
    expect(result.user).toMatchObject({ name: "Ada Organiser", email: "ada@example.com", email_verified: false });
    expect(result.user).not.toHaveProperty("password");
    expect(new Date(result.expiresAt).getTime()).toBeGreaterThan(Date.now());
    expect(await countRows("auth_tokens")).toBe(1);
    expect(await jobsOf("mail.code")).toHaveLength(1);
    expect(await me(result.token)).toEqual(result.user);
  });

  it("rejects weak passwords and duplicate emails together", async () => {
    await makeUser({ email: "ada@example.com" });
    await expect(signUp({ password: "short" })).rejects.toMatchObject({
      status: 422,
      fieldErrors: { password: expect.anything(), email: expect.anything() },
    });
    await expect(signUp({ email: "b@example.com", password: "onlyletterslong" })).rejects.toMatchObject({ status: 422 });
    await expect(register(null, IP)).rejects.toMatchObject({ status: 422 });
  });

  it("lets only one of two simultaneous sign-ups have an address", async () => {
    const results = await Promise.allSettled([signUp(), signUp()]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const failed = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(failed.reason).toMatchObject({ status: 422, fieldErrors: { email: expect.anything() } });
    expect(await countRows("users")).toBe(1);
    expect(await jobsOf("mail.code")).toHaveLength(1);
  });

  it("limits sign-ups from one address", async () => {
    for (let i = 0; i < 10; i++) await expect(register({}, IP)).rejects.toMatchObject({ status: 422 });
    await expect(signUp()).rejects.toMatchObject({ status: 429 });
  });

  it("refuses breached passwords in production only", async () => {
    const fetcher = vi.fn(async () => new Response(""));
    vi.stubGlobal("fetch", fetcher);
    await signUp();
    expect(fetcher).not.toHaveBeenCalled();
    vi.stubEnv("NODE_ENV", "production");
    try {
      await signUp({ email: "c@example.com" });
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("signs in, and answers a wrong password and an unknown email alike", async () => {
    await makeUser({ email: "ada@example.com", password: await hashPassword(PASSWORD) });
    const ok = await login({ email: "ADA@example.com", password: PASSWORD, device_name: "web" }, IP);
    expect(ok.user.email).toBe("ada@example.com");

    const wrong = await login({ email: "ada@example.com", password: "nope-nope-1" }, IP).catch((e) => e.toApiError());
    const unknown = await login({ email: "ghost@example.com", password: "nope-nope-1" }, IP).catch((e) => e.toApiError());
    expect(wrong.status).toBe(422);
    expect(unknown).toEqual(wrong);
  });

  it("locks out repeated attempts against one account, even with the right password", async () => {
    await makeUser({ email: "ada@example.com", password: await hashPassword(PASSWORD) });
    for (let i = 0; i < 5; i++) {
      await expect(login({ email: "ada@example.com", password: "wrong-guess-1" }, IP)).rejects.toMatchObject({ status: 422 });
    }
    await expect(login({ email: "ada@example.com", password: PASSWORD }, IP)).rejects.toMatchObject({ status: 429 });
  });

  it("caps guesses against one account across many addresses", async () => {
    for (let i = 1; i <= 30; i++) {
      await expect(login({ email: "ada@example.com", password: "wrong-guess-1" }, `10.0.0.${i}`)).rejects.toMatchObject({ status: 422 });
    }
    await expect(login({ email: "ada@example.com", password: "wrong-guess-1" }, "10.0.1.1")).rejects.toMatchObject({ status: 429 });
  });
});

describe("sessions", () => {
  it("needs a live token, and logout revokes it quietly", async () => {
    await expect(me("nonsense")).rejects.toMatchObject({ status: 401 });
    const { token } = await signUp();
    await logout(token);
    expect(await countRows("auth_tokens")).toBe(0);
    await expect(me(token)).rejects.toMatchObject({ status: 401 });
    await expect(logout(token)).resolves.toBeUndefined();
    await expect(logout("junk")).resolves.toBeUndefined();
  });

  it("rejects expired tokens", async () => {
    const { token } = await signUp();
    await db.run(sql`UPDATE ${T.auth_tokens} SET expires_at = now() - interval '1 second'`);
    await expect(me(token)).rejects.toMatchObject({ status: 401 });
  });

  it("refuses a scanner device token on account functions", async () => {
    const event = await makeEvent();
    await makeDevice(event);
    const { token } = await issueToken(db, { userId: event.organiser_id, name: "Gate", ability: `scan:${event.id}`, expiresAt: hours(1) });
    for (const call of [() => me(token), () => sendCode(token), () => verifyCode(token, { code: "000000" }, IP)]) {
      await expect(call()).rejects.toMatchObject({ status: 401 });
    }
  });
});

describe("email codes", () => {
  it("blocks organiser actions until the address is confirmed", async () => {
    const { token } = await signUp();
    await expect(createEvent(token, {})).rejects.toMatchObject({ status: 403, code: "email_unverified" });
    await expect(acceptInvitation(token, { token: "a".repeat(64) })).rejects.toMatchObject({ status: 403, code: "email_unverified" });
    expect(await verifyCode(token, { code: await lastCode() }, IP)).toEqual({ status: "verified" });
    expect((await me(token)).email_verified).toBe(true);
    expect(await verifyCode(token, { code: "000000" }, IP)).toEqual({ status: "already_verified" });
    expect(await sendCode(token)).toEqual({ status: "already_verified" });
  });

  it("stores only an HMAC and encrypts the queued code", async () => {
    const { token } = await unverified();
    await sendCode(token);
    const code = await lastCode();
    const row = await db.row<{ code_hash: string }>(sql`SELECT * FROM ${T.email_verification_codes}`);
    expect(row!.code_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify((await jobsOf("mail.code"))[0].payload)).not.toContain(code);
  });

  it("counts wrong guesses for good and locks the code after five", async () => {
    const { user, token } = await unverified();
    await sendCode(token);
    const code = await lastCode();
    const wrong = wrongFor(code);
    for (let i = 1; i <= 4; i++) {
      await expect(verifyCode(token, { code: wrong }, IP)).rejects.toMatchObject({ status: 422, code: "code_invalid" });
      expect((await db.row<{ attempts: number }>(sql`SELECT attempts FROM ${T.email_verification_codes}`))!.attempts).toBe(i);
    }
    await expect(verifyCode(token, { code: wrong }, IP)).rejects.toMatchObject({ status: 429, code: "code_locked" });
    await expect(verifyCode(token, { code }, IP)).rejects.toMatchObject({ status: 429, code: "code_locked" });
    expect(await verified(user.id)).toBe(false);
  });

  it("cannot be guessed past five tries by sending them at once", async () => {
    const { token } = await unverified();
    await sendCode(token);
    const wrong = wrongFor(await lastCode());
    await Promise.allSettled(Array.from({ length: 8 }, () => verifyCode(token, { code: wrong }, IP)));
    expect((await db.row<{ attempts: number }>(sql`SELECT attempts FROM ${T.email_verification_codes}`))!.attempts).toBe(5);
  });

  it("expires codes", async () => {
    const { token } = await unverified();
    await sendCode(token);
    await db.run(sql`UPDATE ${T.email_verification_codes} SET expires_at = now() - interval '1 minute'`);
    await expect(verifyCode(token, { code: await lastCode() }, IP)).rejects.toMatchObject({ status: 422, code: "code_expired" });
  });

  it("replaces the old code, and parallel sends leave one live", async () => {
    const { user, token } = await unverified();
    await Promise.all([sendCode(token), sendCode(token), sendCode(token)]);
    const live = await db.rows(sql`SELECT 1 FROM ${T.email_verification_codes} WHERE consumed_at IS NULL`);
    expect(live).toHaveLength(1);
    expect(await countRows("email_verification_codes")).toBe(3);
    const codes = (await jobsOf("mail.code")).map((job) => decrypt(String(job.payload.secret), JOB_SECRET));
    const results = [];
    for (const code of codes) results.push(await verifyCode(token, { code }, IP).then(() => true, () => false));
    expect(results).toContain(true);
    expect(await verified(user.id)).toBe(true);
    expect(await db.rows(sql`SELECT 1 FROM ${T.email_verification_codes} WHERE consumed_at IS NULL`)).toHaveLength(0);
  });

  it("limits how often codes are sent and checked", async () => {
    const { token } = await unverified();
    for (let i = 0; i < 3; i++) await sendCode(token);
    await expect(sendCode(token)).rejects.toMatchObject({ status: 429 });
    for (let i = 0; i < 10; i++) await verifyCode(token, { code: "abc" }, IP).catch(() => undefined);
    await expect(verifyCode(token, { code: await lastCode() }, IP)).rejects.toMatchObject({ status: 429 });
  });

  it("does not accept another account's code", async () => {
    const alice = await unverified();
    const bob = await unverified();
    await sendCode(alice.token);
    const code = await lastCode();
    await expect(verifyCode(bob.token, { code }, IP)).rejects.toMatchObject({ code: "code_expired" });
    await sendCode(bob.token);
    if ((await lastCode()) !== code) await expect(verifyCode(bob.token, { code }, IP)).rejects.toMatchObject({ code: "code_invalid" });
    expect(await verified(bob.user.id)).toBe(false);
  });
});
