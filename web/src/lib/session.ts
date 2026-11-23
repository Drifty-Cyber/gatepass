import "server-only";
import { cookies } from "next/headers";

const SESSION_COOKIE = "gp_session";
const TOKEN_PATTERN = /^\d+\|[A-Za-z0-9]{40,80}$/;

/**
 * Staff sign-in. The API token lives only in an httpOnly cookie (ADR 0001);
 * browser scripts never see it.
 */
export async function setSession(token: string, expiresAt: string): Promise<void> {
  (await cookies()).set(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    expires: new Date(expiresAt),
  });
}

export async function readSession(): Promise<string | null> {
  const value = (await cookies()).get(SESSION_COOKIE)?.value;
  return value && TOKEN_PATTERN.test(value) ? value : null;
}

export async function clearSession(): Promise<void> {
  (await cookies()).delete(SESSION_COOKIE);
}

/**
 * Scanner device tokens are scoped to one event's scanner pages, and strict
 * same-site so no other site can make this browser scan on its behalf.
 */
function deviceCookieName(eventId: number): string {
  return `gp_device_${eventId}`;
}

export async function setDeviceToken(eventId: number, token: string, expiresAt: string): Promise<void> {
  (await cookies()).set(deviceCookieName(eventId), token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: `/scan/${eventId}`,
    expires: new Date(expiresAt),
  });
}

export async function readDeviceToken(eventId: number): Promise<string | null> {
  const value = (await cookies()).get(deviceCookieName(eventId))?.value;
  return value && TOKEN_PATTERN.test(value) ? value : null;
}

export async function clearDeviceToken(eventId: number): Promise<void> {
  (await cookies()).set(deviceCookieName(eventId), "", { path: `/scan/${eventId}`, maxAge: 0 });
}

/** Only same-site relative paths, so ?next= cannot send people elsewhere. */
export function safeNextPath(next: unknown, fallback = "/scan"): string {
  if (typeof next !== "string" || !next.startsWith("/") || next.startsWith("//") || next.includes("\\")) {
    return fallback;
  }
  return next.length > 200 ? fallback : next;
}
