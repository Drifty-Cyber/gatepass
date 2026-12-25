import "server-only";
import { createPrivateKey, sign } from "node:crypto";
import { db, T } from "@/server/db/client";
import { sql } from "@/server/db/sql";
import { afterResponse } from "@/server/jobs/queue";

/**
 * Optional instant dashboard counter over Supabase Realtime (ADR 0006). Off by
 * default: the dashboard then refreshes itself every 20 seconds.
 *
 * The server sends counts only, never names or emails, on a private channel
 * per event. To listen, a browser needs a short-lived token that this server
 * signs after checking the person's role, and that opens one channel. With no
 * Supabase settings nothing is sent and the dashboard polls instead.
 */
export type LiveStats = { event_id: number; admitted: number; issued: number; sold: number; at: string };

export const LIVE_EVENT = "stats.changed";
export const LIVE_TOKEN_SECONDS = 600;
export const topicFor = (eventId: number): string => `gatepass:event:${eventId}:live`;

type RealtimeConfig = { url: string; publishableKey: string; secretKey: string; signingKey: JsonWebKey & { kid: string } };

export function realtimeConfig(): RealtimeConfig | null {
  const url = process.env.SUPABASE_URL?.trim();
  const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY?.trim();
  const secretKey = process.env.SUPABASE_SECRET_KEY?.trim();
  const signingKey = process.env.SUPABASE_JWT_SIGNING_KEY?.trim();
  if (!url || !publishableKey || !secretKey || !signingKey) return null;
  try {
    const jwk = JSON.parse(signingKey) as JsonWebKey & { kid?: string };
    if (new URL(url).protocol !== "https:" || jwk.crv !== "P-256" || !jwk.d || !jwk.kid) throw new Error("bad settings");
    return { url: new URL(url).origin, publishableKey, secretKey, signingKey: jwk as RealtimeConfig["signingKey"] };
  } catch {
    console.error("Supabase Realtime settings are not valid; the live counter falls back to polling.");
    return null;
  }
}

export async function liveStats(eventId: number): Promise<LiveStats> {
  const row = await db.row<{ admitted: number; issued: number; sold: number }>(sql`
    SELECT
      (SELECT count(*) FROM ${T.tickets} WHERE event_id = ${eventId} AND status = 'used') AS admitted,
      (SELECT count(*) FROM ${T.tickets} WHERE event_id = ${eventId} AND status <> 'void') AS issued,
      (SELECT coalesce(sum(sold), 0)::bigint FROM ${T.ticket_types} WHERE event_id = ${eventId}) AS sold`);
  return { event_id: eventId, ...row!, at: new Date().toISOString() };
}

/**
 * Tells open dashboards that tickets were sold or admitted. It runs after the
 * response and only logs problems: a broken counter must never make a scan or
 * a payment fail.
 */
export function statsChanged(target: { eventId: number } | { orderId: string }): void {
  if (!realtimeConfig()) return;
  afterResponse(async () => {
    const eventId =
      "eventId" in target
        ? target.eventId
        : (await db.row<{ event_id: number }>(sql`SELECT event_id FROM ${T.orders} WHERE id = ${target.orderId}`))?.event_id;
    if (eventId) await broadcast(eventId);
  });
}

export async function broadcast(eventId: number): Promise<void> {
  const settings = realtimeConfig();
  if (!settings) return;
  const response = await fetch(`${settings.url}/realtime/v1/api/broadcast`, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: settings.secretKey },
    body: JSON.stringify({ messages: [{ topic: topicFor(eventId), event: LIVE_EVENT, payload: await liveStats(eventId), private: true }] }),
    cache: "no-store",
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`Supabase Realtime answered ${response.status}.`);
}

/** Only call this after checking that the person may see the event's figures. */
export function liveToken(eventId: number): { url: string; key: string; topic: string; event: string; token: string } | null {
  const settings = realtimeConfig();
  if (!settings) return null;
  const { kid, ...jwk } = settings.signingKey;
  const topic = topicFor(eventId);
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = [
    encode({ alg: "ES256", typ: "JWT", kid }),
    // gp_topic is what the database policy compares with the channel name. The role
    // is "anon" because other apps may share the project: anyone can sign up here,
    // so this token must not open more than the public key already does.
    encode({ role: "anon", gp_topic: topic, iat: now, exp: now + LIVE_TOKEN_SECONDS }),
  ].join(".");
  const key = createPrivateKey({ key: jwk as never, format: "jwk" });
  const signature = sign("sha256", Buffer.from(unsigned), { key, dsaEncoding: "ieee-p1363" }).toString("base64url");
  return { url: settings.url, key: settings.publishableKey, topic, event: LIVE_EVENT, token: `${unsigned}.${signature}` };
}
