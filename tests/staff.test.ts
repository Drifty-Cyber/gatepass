import { describe, expect, it, vi } from "vitest";
import { countRows, fresh, hours, jobsOf, makeDevice, makeEvent, makeStaff, makeUser } from "./support/factories";
import { issueToken } from "@/server/auth/sessions";
import { decrypt, sha256 } from "@/server/crypto";
import { db, T } from "@/server/db/client";
import type { StaffRole, UserRow } from "@/server/db/rows";
import { sql } from "@/server/db/sql";
import { acceptInvitation, invite, listInvitations, listStaff, removeStaff, revokeInvitation } from "@/server/events/staff";
import { JOB_SECRET } from "@/server/jobs/handlers";
import { runDueJobs } from "@/server/jobs/queue";
import { sendMail } from "@/server/mail/send";

vi.mock("@/server/mail/send", () => ({ sendMail: vi.fn(async () => undefined) }));

const signedIn = async (userId: number) => (await issueToken(db, { userId, name: "web", ability: "*", expiresAt: hours(1) })).token;
const person = async (values: Partial<UserRow> = {}) => {
  const user = await makeUser(values);
  return { user, token: await signedIn(user.id) };
};
const staffOn = async (event: { id: number }, role: StaffRole) => {
  const member = await person();
  await makeStaff(event, member.user, role);
  return member;
};
async function owned() {
  const event = await makeEvent();
  return { event, token: await signedIn(event.organiser_id) };
}
const lastSecret = async () => decrypt(String((await jobsOf("mail.invitation")).at(-1)!.payload.secret), JOB_SECRET);
const roleOf = async (eventId: number, userId: number) =>
  (await db.row<{ role: string }>(sql`SELECT role FROM ${T.event_staff} WHERE event_id = ${eventId} AND user_id = ${userId}`))?.role ?? null;
const gate = { email: "gate@example.com", role: "scanner" };

describe("invitations", () => {
  it("emails a link with the token in the fragment and stores only its hash", async () => {
    const { event, token } = await owned();
    const invitation = await invite(token, event.id, { email: " Gate@Example.com ", role: "scanner" });
    expect(invitation).toMatchObject({ email: "gate@example.com", role: "scanner" });
    const secret = await lastSecret();
    expect(secret).toMatch(/^[a-f0-9]{64}$/);
    expect((await fresh<{ token_hash: string }>("staff_invitations", invitation.id)).token_hash).toBe(sha256(secret));
    expect(JSON.stringify((await jobsOf("mail.invitation"))[0].payload)).not.toContain(secret);
    await runDueJobs();
    const mail = vi.mocked(sendMail).mock.calls.at(-1)![0];
    expect(mail.html).toContain(`/invitations/accept#t=${secret}`);
    expect(mail.html).not.toContain("accept?");
  });

  it("lets only a verified owner invite, with a valid role and address", async () => {
    const { event, token } = await owned();
    const manager = await staffOn(event, "manager");
    await expect(invite(manager.token, event.id, gate)).rejects.toMatchObject({ status: 403 });
    for (const bad of [{ ...gate, role: "owner" }, { ...gate, email: "nope" }, null]) {
      await expect(invite(token, event.id, bad)).rejects.toMatchObject({ status: 422 });
    }
    await db.run(sql`UPDATE ${T.users} SET email_verified_at = NULL WHERE id = ${event.organiser_id}`);
    await expect(invite(token, event.id, gate)).rejects.toMatchObject({ status: 403, code: "email_unverified" });
    expect(await countRows("staff_invitations")).toBe(0);
  });

  it("does not invite someone who already has a role, the owner included", async () => {
    const { event, token } = await owned();
    const member = await staffOn(event, "scanner");
    const owner = await fresh<UserRow>("users", event.organiser_id);
    for (const email of [member.user.email, owner.email]) {
      await expect(invite(token, event.id, { email, role: "manager" })).rejects.toMatchObject({ status: 422, fieldErrors: { email: expect.anything() } });
    }
  });

  it("adds the invited person once, and only for the invited address", async () => {
    const { event, token } = await owned();
    const invitee = await person({ email: "gate@example.com" });
    const stranger = await person();
    await invite(token, event.id, gate);
    const secret = await lastSecret();
    await expect(acceptInvitation(stranger.token, { token: secret })).rejects.toMatchObject({ status: 403, code: "invitation_wrong_account" });
    expect(await acceptInvitation(invitee.token, { token: secret })).toEqual({ event: { id: event.id, title: event.title }, role: "scanner" });
    await expect(acceptInvitation(invitee.token, { token: secret })).rejects.toMatchObject({ status: 404, code: "invitation_invalid" });
    expect(await roleOf(event.id, invitee.user.id)).toBe("scanner");
    expect(await roleOf(event.id, stranger.user.id)).toBeNull();
    expect(await listInvitations(token, event.id)).toEqual([]);
  });

  it("accepts once when the link is used twice at the same moment", async () => {
    const { event, token } = await owned();
    const invitee = await person({ email: "gate@example.com" });
    await invite(token, event.id, gate);
    const secret = await lastSecret();
    const results = await Promise.allSettled([1, 2, 3].map(() => acceptInvitation(invitee.token, { token: secret })));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await countRows("event_staff")).toBe(1);
  });

  it("never turns the owner into staff", async () => {
    const { event, token } = await owned();
    await invite(token, event.id, gate);
    await db.run(sql`UPDATE ${T.users} SET email = ${gate.email} WHERE id = ${event.organiser_id}`);
    await acceptInvitation(token, { token: await lastSecret() });
    expect(await countRows("event_staff")).toBe(0);
  });

  it("rejects replaced, expired, revoked and made-up links", async () => {
    const { event, token } = await owned();
    const invitee = await person({ email: "gate@example.com" });
    const refused = (secret: string) => expect(acceptInvitation(invitee.token, { token: secret })).rejects.toMatchObject({ code: "invitation_invalid" });

    await invite(token, event.id, gate);
    const first = await lastSecret();
    const second = await invite(token, event.id, { ...gate, role: "manager" });
    expect((await listInvitations(token, event.id)).map((i) => i.id)).toEqual([second.id]);
    await refused(first);
    const secret = await lastSecret();
    await db.run(sql`UPDATE ${T.staff_invitations} SET expires_at = now() - interval '1 second'`);
    await refused(secret);
    expect(await listInvitations(token, event.id)).toEqual([]);
    const third = await invite(token, event.id, gate);
    await revokeInvitation(token, event.id, third.id);
    await refused(await lastSecret());
    await refused("a".repeat(64));
    await expect(acceptInvitation(invitee.token, { token: "../x" })).rejects.toMatchObject({ status: 422 });
    expect(await countRows("event_staff")).toBe(0);
  });

  it("limits sending and guessing", async () => {
    const { event, token } = await owned();
    for (let i = 0; i < 30; i++) await invite(token, event.id, {}).catch(() => undefined);
    await expect(invite(token, event.id, gate)).rejects.toMatchObject({ status: 429 });
    const guesser = await person();
    for (let i = 0; i < 10; i++) await expect(acceptInvitation(guesser.token, { token: "b".repeat(64) })).rejects.toMatchObject({ status: 404 });
    await expect(acceptInvitation(guesser.token, { token: "b".repeat(64) })).rejects.toMatchObject({ status: 429 });
  });
});

describe("staff", () => {
  it("lists staff to owners and managers only", async () => {
    const { event, token } = await owned();
    const scanner = await staffOn(event, "scanner");
    const manager = await staffOn(event, "manager");
    expect(await listStaff(manager.token, event.id)).toHaveLength(2);
    expect((await listStaff(token, event.id))[0]).toEqual({ user_id: scanner.user.id, name: scanner.user.name, email: scanner.user.email, role: "scanner" });
    await expect(listStaff(scanner.token, event.id)).rejects.toMatchObject({ status: 403 });
    await expect(listInvitations(scanner.token, event.id)).rejects.toMatchObject({ status: 403 });
    await expect(removeStaff(manager.token, event.id, scanner.user.id)).rejects.toMatchObject({ status: 403 });
    await expect(revokeInvitation(manager.token, event.id, 1)).rejects.toMatchObject({ status: 403 });
  });

  it("removes a person and cuts off their phones for this event only", async () => {
    const { event, token } = await owned();
    const other = await makeEvent();
    const scanner = await staffOn(event, "scanner");
    await makeStaff(other, scanner.user, "scanner");
    const phone = async (on: typeof event) => {
      const issued = await issueToken(db, { userId: scanner.user.id, name: "Gate", ability: `scan:${on.id}`, expiresAt: hours(1) });
      return makeDevice(on, { user_id: scanner.user.id, auth_token_id: issued.id });
    };
    const here = await phone(event);
    const there = await phone(other);

    await removeStaff(token, event.id, scanner.user.id);

    expect(await roleOf(event.id, scanner.user.id)).toBeNull();
    expect((await fresh<{ revoked_at: Date | null }>("scanner_devices", here.id)).revoked_at).not.toBeNull();
    expect((await fresh<{ revoked_at: Date | null }>("scanner_devices", there.id)).revoked_at).toBeNull();
    const left = await db.rows<{ id: number; ability: string }>(sql`SELECT id, ability FROM ${T.auth_tokens} WHERE user_id = ${scanner.user.id}`);
    expect(left.map((t) => t.id)).not.toContain(here.auth_token_id);
    expect(left.map((t) => t.id)).toContain(there.auth_token_id);
    await expect(removeStaff(token, event.id, scanner.user.id)).rejects.toMatchObject({ status: 404 });
  });

  it("keeps one organiser away from another's staff and invitations", async () => {
    const mine = await owned();
    const theirs = await owned();
    const member = await staffOn(theirs.event, "scanner");
    const invitation = await invite(theirs.token, theirs.event.id, gate);
    const calls = [
      () => listStaff(mine.token, theirs.event.id),
      () => listInvitations(mine.token, theirs.event.id),
      () => invite(mine.token, theirs.event.id, gate),
      () => removeStaff(mine.token, theirs.event.id, member.user.id),
      () => removeStaff(mine.token, mine.event.id, member.user.id),
      () => revokeInvitation(mine.token, theirs.event.id, invitation.id),
      () => revokeInvitation(mine.token, mine.event.id, invitation.id),
    ];
    for (const call of calls) await expect(call()).rejects.toMatchObject({ status: 404 });
    expect(await roleOf(theirs.event.id, member.user.id)).toBe("scanner");
    expect(await listInvitations(theirs.token, theirs.event.id)).toHaveLength(1);
  });

  it("refuses a scanner device token everywhere", async () => {
    const { event } = await owned();
    const { token } = await issueToken(db, { userId: event.organiser_id, name: "Gate", ability: `scan:${event.id}`, expiresAt: hours(1) });
    const calls = [
      () => listStaff(token, event.id),
      () => removeStaff(token, event.id, 1),
      () => listInvitations(token, event.id),
      () => invite(token, event.id, gate),
      () => revokeInvitation(token, event.id, 1),
      () => acceptInvitation(token, { token: "a".repeat(64) }),
    ];
    for (const call of calls) await expect(call()).rejects.toMatchObject({ status: 401 });
  });
});
