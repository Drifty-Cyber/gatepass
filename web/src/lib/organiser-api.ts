import "server-only";
import type { ApiError } from "@/lib/types";

export type { ConflictRow, DashboardEvent, EventStats, InvitationRow, Me, OrderRow, StaffRow } from "@/lib/types";

/**
 * Calls the API as the signed-in organiser. The session token comes from the
 * httpOnly cookie on this server and is never sent to the browser.
 */
type Result<T> = { ok: true; data: T } | { ok: false; error: ApiError };

function base(): string {
  const url = process.env.GATEPASS_API_URL;
  if (!url) throw new Error("GATEPASS_API_URL is not set");
  return url.replace(/\/+$/, "");
}

export async function call<T>(token: string, method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<Result<T>> {
  const response = await fetch(`${base()}${path}`, {
    method,
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
  });

  if (response.status === 204) {
    return { ok: true, data: undefined as T };
  }

  const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;

  if (!response.ok) {
    return {
      ok: false,
      error: {
        status: response.status,
        message: typeof json.message === "string" ? json.message : "Something went wrong.",
        code: typeof json.code === "string" ? json.code : undefined,
        fieldErrors: (json.errors as Record<string, string[]>) ?? undefined,
      },
    };
  }

  return { ok: true, data: json as T };
}

export function firstError(error: ApiError): string {
  return Object.values(error.fieldErrors ?? {})[0]?.[0] ?? error.message;
}
