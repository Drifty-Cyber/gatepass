import "server-only";
import type { ApiError } from "@/lib/api";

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

export type Me = { id: number; name: string; email: string; email_verified: boolean };

export type DashboardEvent = {
  id: number;
  slug: string;
  title: string;
  description: string | null;
  venue_name: string;
  venue_address: string | null;
  starts_at: string;
  ends_at: string;
  timezone: string;
  currency: string;
  status: "draft" | "published" | "cancelled";
  my_role: "owner" | "manager" | "scanner" | null;
  ticket_types?: {
    id: number;
    name: string;
    price_kobo: number;
    capacity: number;
    sold: number;
    reserved: number;
    remaining: number;
    per_order_limit: number;
  }[];
};

export type EventStats = {
  totals: {
    capacity: number;
    sold: number;
    reserved: number;
    admitted: number;
    revenue_kobo: number;
    orders_paid: number;
    orders_pending: number;
    refunds: number;
    needs_review: number;
    scan_conflicts: number;
  };
  ticket_types: { id: number; name: string; capacity: number; sold: number; admitted: number; revenue_kobo: number }[];
  admissions_per_minute: { minute: string; admitted: number }[];
};

export type OrderRow = {
  id: string;
  reference: string;
  buyer_name: string;
  buyer_email: string;
  status: string;
  total_kobo: number;
  tickets: number;
  created_at: string;
};

export type StaffRow = { user_id: number; name: string; email: string; role: string };
export type InvitationRow = { id: number; email: string; role: string; expires_at: string };
export type ConflictRow = {
  ticket_id: string;
  ticket_type: string | null;
  order_reference: string | null;
  holder: string | null;
  first_admitted_at: string | null;
  first_admitted_by: string | null;
  second_admitted_at: string | null;
  second_admitted_by: string;
};

export function firstError(error: ApiError): string {
  return Object.values(error.fieldErrors ?? {})[0]?.[0] ?? error.message;
}
