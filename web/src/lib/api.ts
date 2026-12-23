import "server-only";
import { cacheLife } from "next/cache";

import type { ApiError, Order, PublicEvent, StaffEvent } from "@/lib/types";
import { SLUG_PATTERN, UUID_PATTERN } from "@/lib/types";

export * from "@/lib/types";

function apiBaseUrl(): string {
  const url = process.env.GATEPASS_API_URL;
  if (!url) {
    throw new Error("GATEPASS_API_URL is not set");
  }
  return url.replace(/\/+$/, "");
}

async function toApiError(response: Response): Promise<ApiError> {
  const body = (await response.json().catch(() => ({}))) as {
    message?: string;
    code?: string;
    details?: Record<string, unknown>;
    errors?: Record<string, string[]>;
  };

  return {
    status: response.status,
    message: body.message ?? "Something went wrong. Please try again.",
    code: body.code,
    details: body.details,
    fieldErrors: body.errors,
  };
}

/**
 * Returns null when the event does not exist or is not public. Cached for a
 * short time so popular event pages do not hit the API on every view;
 * checkout re-checks availability, so slightly stale numbers are safe.
 */
export async function getPublicEvent(slug: string): Promise<PublicEvent | null> {
  "use cache";
  cacheLife({ stale: 30, revalidate: 30, expire: 300 });

  // Validate before building the URL so a crafted slug cannot change the path.
  if (!SLUG_PATTERN.test(slug)) {
    return null;
  }

  const response = await fetch(`${apiBaseUrl()}/events/${encodeURIComponent(slug)}`, {
    headers: { Accept: "application/json" },
  });

  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`Event API returned ${response.status}`);
  }

  const body = (await response.json()) as { data: PublicEvent };
  return body.data;
}

export type CreateOrderInput = {
  buyer_name: string;
  buyer_email: string;
  items: { ticket_type_id: number; quantity: number }[];
};

/**
 * Never cached. `clientIp` is forwarded so the API rate-limits each buyer
 * separately; the API only trusts it because this server is a trusted proxy.
 */
export async function createOrder(
  slug: string,
  input: CreateOrderInput,
  idempotencyKey: string,
  clientIp: string | null,
): Promise<{ ok: true; order: Order } | { ok: false; error: ApiError }> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
    "Idempotency-Key": idempotencyKey,
  };
  if (clientIp) {
    headers["X-Forwarded-For"] = clientIp;
  }

  const response = await fetch(`${apiBaseUrl()}/events/${encodeURIComponent(slug)}/orders`, {
    method: "POST",
    headers,
    body: JSON.stringify(input),
    cache: "no-store",
  });

  if (!response.ok) {
    return { ok: false, error: await toApiError(response) };
  }

  const body = (await response.json()) as { data: Order };
  return { ok: true, order: body.data };
}

export async function getOrder(id: string, token: string): Promise<Order | null> {
  if (!UUID_PATTERN.test(id)) {
    return null;
  }

  const response = await fetch(`${apiBaseUrl()}/orders/${id}`, {
    headers: { Accept: "application/json", "X-Order-Token": token },
    cache: "no-store",
  });

  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`Order API returned ${response.status}`);
  }

  const body = (await response.json()) as { data: Order };
  return body.data;
}

export async function startPayment(
  id: string,
  token: string,
): Promise<{ ok: true; authorizationUrl: string | null } | { ok: false; error: ApiError }> {
  if (!UUID_PATTERN.test(id)) {
    return { ok: false, error: { status: 404, message: "Unknown order." } };
  }

  const response = await fetch(`${apiBaseUrl()}/orders/${id}/pay`, {
    method: "POST",
    headers: { Accept: "application/json", "X-Order-Token": token },
    cache: "no-store",
  });

  if (!response.ok) {
    return { ok: false, error: await toApiError(response) };
  }

  const body = (await response.json()) as { authorization_url: string | null };
  return { ok: true, authorizationUrl: body.authorization_url };
}

/** Asks the API to check with Paystack. Returns false if that could not be done yet. */
export async function verifyPayment(id: string, token: string): Promise<boolean> {
  if (!UUID_PATTERN.test(id)) {
    return false;
  }

  const response = await fetch(`${apiBaseUrl()}/orders/${id}/verify`, {
    method: "POST",
    headers: { Accept: "application/json", "X-Order-Token": token },
    cache: "no-store",
  });

  return response.ok;
}

export async function cancelOrder(id: string, token: string): Promise<{ ok: boolean; error?: ApiError }> {
  if (!UUID_PATTERN.test(id)) {
    return { ok: false };
  }

  const response = await fetch(`${apiBaseUrl()}/orders/${id}/cancel`, {
    method: "POST",
    headers: { Accept: "application/json", "X-Order-Token": token },
    cache: "no-store",
  });

  return response.ok ? { ok: true } : { ok: false, error: await toApiError(response) };
}

// ---------------------------------------------------------------------------
// Staff (session) and scanner (device) calls. Tokens live in httpOnly cookies
// and are only ever handled on this server.
// ---------------------------------------------------------------------------

async function authedFetch(path: string, token: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${apiBaseUrl()}${path}`, {
    ...init,
    headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...init.headers },
    cache: "no-store",
  });
}

export async function login(
  email: string,
  password: string,
  clientIp: string | null,
): Promise<{ ok: true; token: string; expiresAt: string; name: string } | { ok: false; error: ApiError }> {
  const headers: Record<string, string> = { Accept: "application/json", "Content-Type": "application/json" };
  if (clientIp) headers["X-Forwarded-For"] = clientIp;

  const response = await fetch(`${apiBaseUrl()}/auth/login`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email, password, device_name: "gatepass-web" }),
    cache: "no-store",
  });

  if (!response.ok) {
    return { ok: false, error: await toApiError(response) };
  }

  const body = (await response.json()) as { token: string; expires_at: string; user: { name: string } };
  return { ok: true, token: body.token, expiresAt: body.expires_at, name: body.user.name };
}

export async function logout(token: string): Promise<void> {
  await authedFetch("/auth/logout", token, { method: "POST" }).catch(() => undefined);
}

/** Returns null when the session token is no longer valid. */
export async function getMyEvents(token: string): Promise<StaffEvent[] | null> {
  const response = await authedFetch("/organiser/events", token);
  if (response.status === 401) return null;
  if (!response.ok) throw new Error(`Events API returned ${response.status}`);
  return ((await response.json()) as { data: StaffEvent[] }).data;
}

export async function registerScannerDevice(
  token: string,
  eventId: number,
  name: string,
): Promise<{ ok: true; deviceToken: string; expiresAt: string } | { ok: false; error: ApiError }> {
  const response = await authedFetch(`/scanner/events/${eventId}/devices`, token, {
    method: "POST",
    body: JSON.stringify({ name }),
  });
  if (!response.ok) return { ok: false, error: await toApiError(response) };
  const body = (await response.json()) as { token: string; expires_at: string };
  return { ok: true, deviceToken: body.token, expiresAt: body.expires_at };
}

export async function scanTicket(deviceToken: string, payload: string): Promise<{ status: number; body: unknown }> {
  const response = await authedFetch("/scanner/scan", deviceToken, { method: "POST", body: JSON.stringify({ payload }) });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

export async function scannerStatus(deviceToken: string): Promise<{ status: number; body: unknown }> {
  const response = await authedFetch("/scanner/me", deviceToken);
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

export async function acceptInvitation(
  token: string,
  invitationToken: string,
): Promise<{ ok: true; eventTitle: string; role: string } | { ok: false; error: ApiError }> {
  const response = await authedFetch("/invitations/accept", token, {
    method: "POST",
    body: JSON.stringify({ token: invitationToken }),
  });
  if (!response.ok) return { ok: false, error: await toApiError(response) };
  const body = (await response.json()) as { data: { event: { title: string }; role: string } };
  return { ok: true, eventTitle: body.data.event.title, role: body.data.role };
}

export async function scannerSignOut(deviceToken: string): Promise<void> {
  await authedFetch("/scanner/sign-out", deviceToken, { method: "POST" }).catch(() => undefined);
}

export async function scannerManifest(deviceToken: string, since: string | null): Promise<{ status: number; body: unknown }> {
  const query = since ? `?since=${encodeURIComponent(since)}` : "";
  const response = await authedFetch(`/scanner/manifest${query}`, deviceToken);
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

export async function scannerSync(deviceToken: string, scans: unknown[]): Promise<{ status: number; body: unknown }> {
  const response = await authedFetch("/scanner/sync", deviceToken, { method: "POST", body: JSON.stringify({ scans }) });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}
