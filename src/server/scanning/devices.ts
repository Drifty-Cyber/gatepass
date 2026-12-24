import "server-only";
import { z } from "zod";
import { findSession, issueToken, requireUser, requireVerified, revokeToken } from "@/server/auth/sessions";
import { db, T, transaction } from "@/server/db/client";
import type { EventRow, ScannerDeviceRow } from "@/server/db/rows";
import { sql } from "@/server/db/sql";
import { AppError, invalid, notFound, unauthenticated } from "@/server/errors";
import { lockEvent } from "@/server/events/access";
import { limits, rateLimit } from "@/server/rate-limit";
import { publicKeyFor } from "@/server/scanning/signer";
import { id, line, parse } from "@/server/validate";

export const MAX_DEVICES_PER_USER_PER_EVENT = 5;
/** Device tokens keep working this long after the event ends (late exits, re-entry checks). */
const GRACE_MS_AFTER_EVENT = 12 * 3_600_000;

export type Device = { device: ScannerDeviceRow; event: EventRow; tokenId: number };

/** The date format the phone has always received: whole seconds with a numeric offset. */
export const iso = (date: Date): string => date.toISOString().replace(/\.\d{3}Z$/, "+00:00");

export const eventSummary = (event: EventRow) => ({
  id: event.id,
  title: event.title,
  venue_name: event.venue_name,
  starts_at: iso(event.starts_at),
  ends_at: iso(event.ends_at),
  timezone: event.timezone,
});

/** Lets the scanner reject forged codes without a network. */
export const signingKey = async (eventId: number, on = db) => ({ ...(await publicKeyFor(eventId, on)), algorithm: "Ed25519" as const });

const findEvent = (eventId: number) => db.row<EventRow>(sql`SELECT * FROM ${T.events} WHERE id = ${eventId}`);

async function hasRole(event: EventRow, userId: number): Promise<boolean> {
  if (event.organiser_id === userId) return true;
  return (await db.row(sql`SELECT 1 AS staff FROM ${T.event_staff} WHERE event_id = ${event.id} AND user_id = ${userId}`)) !== null;
}

const registration = z.object({ name: line("a name for this device", 1, 60) });

/**
 * Turns a staff member's login into a narrow, per-event device token. The
 * token can only scan this event and expires after it ends.
 */
export async function registerDevice(sessionToken: unknown, eventId: unknown, input: unknown) {
  const { user } = await requireUser(sessionToken);
  requireVerified(user);
  await rateLimit(...limits.deviceRegister(user.id));

  const parsedId = id.safeParse(eventId);
  const event = parsedId.success ? await findEvent(parsedId.data) : null;
  // The same answer for "no such event" and "not yours", so ids cannot be probed.
  if (!event || !(await hasRole(event, user.id))) throw notFound();

  const { name } = parse(registration, input);
  if (event.status !== "published") throw invalid({ event: ["Only published events can be scanned."] });
  const expiresAt = new Date(event.ends_at.getTime() + GRACE_MS_AFTER_EVENT);
  if (expiresAt.getTime() <= Date.now()) throw invalid({ event: ["This event has finished."] });

  return transaction(async (tx) => {
    // Parallel registrations queue on the event row, so none can count before the
    // others insert. Removing staff takes the same lock, so checking the role again
    // here means a removed person cannot be left holding a live device.
    await lockEvent(tx, user.id, event.id, "staff");
    const active = await tx.row<{ count: number }>(sql`
      SELECT count(*) AS count FROM ${T.scanner_devices} WHERE event_id = ${event.id} AND user_id = ${user.id} AND revoked_at IS NULL`);
    if (active!.count >= MAX_DEVICES_PER_USER_PER_EVENT) {
      throw invalid({ name: [`You already have ${MAX_DEVICES_PER_USER_PER_EVENT} devices for this event. Remove one first.`] });
    }

    const token = await issueToken(tx, { userId: user.id, name: `scanner:${event.id}`, ability: `scan:${event.id}`, expiresAt });
    const device = await tx.row<{ id: number; name: string }>(sql`
      INSERT INTO ${T.scanner_devices} (event_id, user_id, name, auth_token_id)
      VALUES (${event.id}, ${user.id}, ${name}, ${token.id}) RETURNING id, name`);

    return {
      device: device!,
      token: token.token,
      expires_at: iso(expiresAt),
      event: eventSummary(event),
      signing_key: await signingKey(event.id, tx),
    };
  });
}

/**
 * Only a registered, unrevoked device may scan, and only while its user still
 * has a role on the event. Checked on every call, so removing someone from the
 * staff list stops their phone at the next scan.
 */
export async function requireDevice(deviceToken: unknown): Promise<Device> {
  const session = await findSession(deviceToken);
  if (!session) throw unauthenticated();

  const device = await db.row<ScannerDeviceRow>(sql`SELECT * FROM ${T.scanner_devices} WHERE auth_token_id = ${session.tokenId}`);
  if (!device || device.revoked_at || device.user_id !== session.user.id || session.ability !== `scan:${device.event_id}`) {
    throw new AppError(403, "This device is not registered for scanning.", "device_not_registered");
  }
  const event = await findEvent(device.event_id);
  if (!event) throw notFound();
  if (!(await hasRole(event, session.user.id))) {
    throw new AppError(403, "You are no longer on the staff for this event.", "not_staff");
  }

  await rateLimit(...limits.scan(session.tokenId));
  await db.run(sql`UPDATE ${T.scanner_devices} SET last_seen_at = now() WHERE id = ${device.id}`);
  return { device, event, tokenId: session.tokenId };
}

export async function scannerMe(deviceToken: unknown) {
  const { device, event } = await requireDevice(deviceToken);
  const stats = await db.row<{ admitted: number; issued: number; scanned_by_this_device: number }>(sql`
    SELECT
      (SELECT count(*) FROM ${T.tickets} WHERE event_id = ${event.id} AND status = 'used') AS admitted,
      (SELECT count(*) FROM ${T.tickets} WHERE event_id = ${event.id} AND status <> 'void') AS issued,
      (SELECT count(*) FROM ${T.scans} WHERE device_id = ${device.id} AND result = 'admitted') AS scanned_by_this_device`);
  return { device: { id: device.id, name: device.name }, event: eventSummary(event), stats: stats! };
}

/** Revokes the calling device, for example a phone handed back at the end of a shift. */
export async function signOutDevice(deviceToken: unknown): Promise<{ status: "signed_out" }> {
  const { device, tokenId } = await requireDevice(deviceToken);
  await transaction(async (tx) => {
    await tx.run(sql`UPDATE ${T.scanner_devices} SET revoked_at = now() WHERE id = ${device.id}`);
    await revokeToken(tokenId, tx);
  });
  return { status: "signed_out" };
}
