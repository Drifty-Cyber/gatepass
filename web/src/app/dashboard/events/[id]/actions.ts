"use server";

import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { call, firstError } from "@/lib/organiser-api";
import { readSession } from "@/lib/session";

export type FormState = { error?: string; notice?: string };

const validId = (n: number) => Number.isSafeInteger(n) && n > 0;

async function session(): Promise<string> {
  const token = await readSession();
  if (!token) redirect("/login?next=/dashboard");
  return token;
}

async function simple(path: string, method: "POST" | "DELETE", body?: unknown): Promise<FormState> {
  const result = await call(await session(), method, path, body);
  if (!result.ok) return { error: firstError(result.error) };
  refresh();
  return {};
}

export async function publishEvent(eventId: number): Promise<FormState> {
  return validId(eventId) ? simple(`/organiser/events/${eventId}/publish`, "POST") : { error: "Unknown event." };
}

export async function cancelEvent(eventId: number): Promise<FormState> {
  return validId(eventId) ? simple(`/organiser/events/${eventId}/cancel`, "POST") : { error: "Unknown event." };
}

export async function deleteTicketType(eventId: number, ticketTypeId: number): Promise<FormState> {
  if (!validId(eventId) || !validId(ticketTypeId)) return { error: "Unknown ticket type." };
  return simple(`/organiser/events/${eventId}/ticket-types/${ticketTypeId}`, "DELETE");
}

export async function revokeInvitation(eventId: number, invitationId: number): Promise<FormState> {
  if (!validId(eventId) || !validId(invitationId)) return { error: "Unknown invitation." };
  return simple(`/organiser/events/${eventId}/invitations/${invitationId}`, "DELETE");
}

export async function removeStaff(eventId: number, userId: number): Promise<FormState> {
  if (!validId(eventId) || !validId(userId)) return { error: "Unknown staff member." };
  return simple(`/organiser/events/${eventId}/staff/${userId}`, "DELETE");
}

export async function addTicketType(eventId: number, _prev: FormState, formData: FormData): Promise<FormState> {
  if (!validId(eventId)) return { error: "Unknown event." };

  const naira = Number(String(formData.get("price") ?? "").replace(/,/g, ""));
  const capacity = Number(formData.get("capacity"));
  const perOrder = Number(formData.get("per_order_limit") || 10);
  if (!Number.isFinite(naira) || naira < 0 || !Number.isInteger(capacity) || capacity < 1) {
    return { error: "Enter a price (0 for free) and a capacity of at least 1." };
  }

  const result = await call(await session(), "POST", `/organiser/events/${eventId}/ticket-types`, {
    name: String(formData.get("name") ?? "").trim().slice(0, 100),
    price_kobo: Math.round(naira * 100),
    capacity,
    per_order_limit: perOrder,
  });

  if (!result.ok) return { error: firstError(result.error) };
  refresh();
  return { notice: "Ticket type added." };
}

export async function inviteStaff(eventId: number, _prev: FormState, formData: FormData): Promise<FormState> {
  if (!validId(eventId)) return { error: "Unknown event." };

  const role = String(formData.get("role"));
  if (role !== "manager" && role !== "scanner") return { error: "Choose a role." };

  const email = String(formData.get("email") ?? "").trim().slice(0, 254);
  const result = await call(await session(), "POST", `/organiser/events/${eventId}/invitations`, { email, role });

  if (!result.ok) {
    return { error: result.error.code === "email_unverified" ? "Confirm your email before inviting staff." : firstError(result.error) };
  }
  refresh();
  return { notice: `Invitation sent to ${email}.` };
}
