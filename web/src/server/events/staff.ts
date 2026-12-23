import "server-only";
import { z } from "zod";
import type { InvitationRow, StaffRow } from "@/lib/types";
import { requireUser, requireVerified } from "@/server/auth/sessions";
import { encrypt, randomHex, safeEqual, sha256 } from "@/server/crypto";
import { db, T, transaction } from "@/server/db/client";
import type { StaffRole } from "@/server/db/rows";
import { sql } from "@/server/db/sql";
import { AppError, invalid, notFound } from "@/server/errors";
import { lockEvent, requireRole, rowId } from "@/server/events/access";
import { JOB_SECRET } from "@/server/jobs/handlers";
import { enqueue, runJobsAfterResponse } from "@/server/jobs/queue";
import { limits, rateLimit } from "@/server/rate-limit";
import { email, parse } from "@/server/validate";

const EXPIRES_IN_DAYS = 7;

const invitationInput = z.object({ email, role: z.enum(["manager", "scanner"], { error: "Choose a role." }) });
const acceptInput = z.object({
  token: z.string({ error: "This invitation link is not complete." }).trim().regex(/^[a-f0-9]{64}$/, "This invitation link is not complete."),
});

type Invitation = { id: number; email: string; role: StaffRole; expires_at: Date };

const asInvitation = (row: Invitation): InvitationRow => ({
  id: row.id,
  email: row.email,
  role: row.role,
  expires_at: row.expires_at.toISOString(),
});

export async function listStaff(token: string, eventId: number): Promise<StaffRow[]> {
  const { event } = await requireRole(token, eventId, "manage");
  return db.rows<StaffRow>(sql`
    SELECT s.user_id, u.name, u.email, s.role FROM ${T.event_staff} s JOIN ${T.users} u ON u.id = s.user_id
    WHERE s.event_id = ${event.id} ORDER BY s.id`);
}

export async function removeStaff(token: string, eventId: number, userId: number): Promise<void> {
  const { session, event: seen } = await requireRole(token, eventId, "owner");
  const staffId = rowId(userId);

  await transaction(async (tx) => {
    const { event } = await lockEvent(tx, session.user.id, seen.id, "owner");
    const removed = await tx.run(sql`DELETE FROM ${T.event_staff} WHERE event_id = ${event.id} AND user_id = ${staffId}`);
    if (removed === 0) throw notFound();

    // Their phones stop scanning straight away.
    // Devices before tokens, the order a phone signing out uses.
    await tx.run(sql`
      UPDATE ${T.scanner_devices} SET revoked_at = coalesce(revoked_at, now()) WHERE event_id = ${event.id} AND user_id = ${staffId}`);
    await tx.run(sql`
      DELETE FROM ${T.auth_tokens} WHERE id IN (
        SELECT auth_token_id FROM ${T.scanner_devices}
        WHERE event_id = ${event.id} AND user_id = ${staffId} AND auth_token_id IS NOT NULL)`);
  });
}

export async function listInvitations(token: string, eventId: number): Promise<InvitationRow[]> {
  const { event } = await requireRole(token, eventId, "manage");
  const rows = await db.rows<Invitation>(sql`
    SELECT id, email, role, expires_at FROM ${T.staff_invitations}
    WHERE event_id = ${event.id} AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now() ORDER BY id`);
  return rows.map(asInvitation);
}

/**
 * The link carries a random token (only its hash is stored), expires after a
 * week, works once, and only for an account with the invited email address.
 */
export async function invite(token: string, eventId: number, input: unknown): Promise<InvitationRow> {
  const { session, event: seen } = await requireRole(token, eventId, "owner");
  requireVerified(session.user);
  await rateLimit(...limits.invite(session.user.id));
  const data = parse(invitationInput, input);
  const secret = randomHex(32);

  const invitation = await transaction(async (tx) => {
    const { event } = await lockEvent(tx, session.user.id, seen.id, "owner");
    const holder = await tx.row(sql`
      SELECT 1 AS found FROM ${T.users} u WHERE u.email = ${data.email} AND (u.id = ${event.organiser_id}
        OR EXISTS (SELECT 1 FROM ${T.event_staff} s WHERE s.event_id = ${event.id} AND s.user_id = u.id))`);
    if (holder) throw invalid({ email: ["This person already has a role on this event."] });

    // A fresh invite replaces any earlier open one for the same address.
    await tx.run(sql`
      UPDATE ${T.staff_invitations} SET revoked_at = now()
      WHERE event_id = ${event.id} AND email = ${data.email} AND accepted_at IS NULL AND revoked_at IS NULL`);
    const row = await tx.row<Invitation>(sql`
      INSERT INTO ${T.staff_invitations} (event_id, email, role, token_hash, invited_by, expires_at)
      VALUES (${event.id}, ${data.email}, ${data.role}, ${sha256(secret)}, ${session.user.id}, now() + make_interval(days => ${EXPIRES_IN_DAYS}))
      RETURNING id, email, role, expires_at`);
    await enqueue(tx, "mail.invitation", { invitation_id: row!.id, secret: encrypt(secret, JOB_SECRET) });
    return row!;
  });
  runJobsAfterResponse();
  return asInvitation(invitation);
}

export async function revokeInvitation(token: string, eventId: number, invitationId: number): Promise<void> {
  const { session, event: seen } = await requireRole(token, eventId, "owner");
  const id = rowId(invitationId);

  await transaction(async (tx) => {
    const { event } = await lockEvent(tx, session.user.id, seen.id, "owner");
    const revoked = await tx.run(sql`UPDATE ${T.staff_invitations} SET revoked_at = now() WHERE id = ${id} AND event_id = ${event.id}`);
    if (revoked === 0) throw notFound();
  });
}

const unusable = () => new AppError(404, "This invitation is invalid or has expired.", "invitation_invalid");

export async function acceptInvitation(token: string, input: unknown): Promise<{ event: { id: number; title: string }; role: StaffRole }> {
  const { user } = await requireUser(token);
  requireVerified(user);
  await rateLimit(...limits.inviteAccept(user.id));
  const hash = sha256(parse(acceptInput, input).token);

  return transaction(async (tx) => {
    // Read without a lock only to learn the event: the event is always locked first.
    const found = await tx.row<{ event_id: number }>(sql`SELECT event_id FROM ${T.staff_invitations} WHERE token_hash = ${hash}`);
    if (!found) throw unusable();
    const event = await tx.row<{ id: number; title: string; organiser_id: number }>(sql`
      SELECT id, title, organiser_id FROM ${T.events} WHERE id = ${found.event_id} FOR NO KEY UPDATE`);
    const invitation = await tx.row<{ id: number; email: string; role: StaffRole }>(sql`
      SELECT id, email, role FROM ${T.staff_invitations}
      WHERE token_hash = ${hash} AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now() FOR UPDATE`);
    if (!event || !invitation) throw unusable();

    // A forwarded link is useless to anyone signed in with a different address.
    if (!safeEqual(invitation.email, user.email.toLowerCase())) {
      throw new AppError(403, "This invitation was sent to a different email address.", "invitation_wrong_account");
    }

    // The owner already outranks any invited role.
    if (event.organiser_id !== user.id) {
      await tx.run(sql`
        INSERT INTO ${T.event_staff} (event_id, user_id, role) VALUES (${event.id}, ${user.id}, ${invitation.role})
        ON CONFLICT (event_id, user_id) DO UPDATE SET role = excluded.role, updated_at = now()`);
    }
    await tx.run(sql`UPDATE ${T.staff_invitations} SET accepted_at = now(), accepted_by = ${user.id} WHERE id = ${invitation.id}`);
    return { event: { id: event.id, title: event.title }, role: invitation.role };
  });
}
