"use server";

import { redirect } from "next/navigation";
import { call, type DashboardEvent, firstError } from "@/lib/organiser-api";
import { readSession } from "@/lib/session";

export type CreateEventState = { error?: string; fieldErrors?: Record<string, string>; values?: Record<string, string> };

/**
 * The form sends local date and time in the event's timezone; the API wants
 * an exact instant, so the offset for that timezone is applied here.
 */
function toInstant(local: string, timeZone: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(local)) return null;
  const asUtc = new Date(`${local}:00Z`);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(asUtc);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const zoned = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"));
  const offset = zoned - asUtc.getTime();
  return new Date(asUtc.getTime() - offset).toISOString();
}

export async function createEvent(_prev: CreateEventState, formData: FormData): Promise<CreateEventState> {
  const token = await readSession();
  if (!token) redirect("/login?next=/dashboard/events/new");

  const values = Object.fromEntries(["title", "description", "venue_name", "venue_address", "starts_at", "ends_at", "timezone"].map((k) => [k, String(formData.get(k) ?? "").trim()]));
  const timezone = values.timezone || "Africa/Lagos";
  const startsAt = toInstant(values.starts_at, timezone);
  const endsAt = toInstant(values.ends_at, timezone);

  if (!startsAt || !endsAt) {
    return { error: "Enter a start and end date and time.", values };
  }

  const result = await call<{ data: DashboardEvent }>(token, "POST", "/organiser/events", {
    title: values.title,
    description: values.description || null,
    venue_name: values.venue_name,
    venue_address: values.venue_address || null,
    starts_at: startsAt,
    ends_at: endsAt,
    timezone,
  });

  if (!result.ok) {
    const fieldErrors: Record<string, string> = {};
    for (const [field, messages] of Object.entries(result.error.fieldErrors ?? {})) fieldErrors[field] = messages[0];
    return { error: result.error.code === "email_unverified" ? "Confirm your email before creating events." : firstError(result.error), fieldErrors, values };
  }

  redirect(`/dashboard/events/${result.data.data.id}`);
}
