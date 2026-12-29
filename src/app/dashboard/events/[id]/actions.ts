"use server";

import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { readSession } from "@/lib/session";
import { firstError } from "@/lib/types";
import { attempt } from "@/server/errors";
import { cancelEvent as cancel, publishEvent as publish } from "@/server/events/events";
import { retryRefunds as retry } from "@/server/events/cancellation";
import { invite, removeStaff as remove, revokeInvitation as revoke } from "@/server/events/staff";
import { addTicketType as addType, deleteTicketType as deleteType } from "@/server/events/ticket-types";

export type FormState = { error?: string; notice?: string };

async function session(): Promise<string> {
  const token = await readSession();
  if (!token) redirect("/login?next=/dashboard");
  return token;
}

/** Ids arrive from the browser; every service checks them and the caller's role again. */
async function run(fn: (token: string) => Promise<unknown>): Promise<FormState> {
  const token = await session();
  const result = await attempt(() => fn(token));
  if (!result.ok) return { error: firstError(result.error) };
  refresh();
  return {};
}

export async function publishEvent(eventId: number): Promise<FormState> {
  return run((token) => publish(token, eventId));
}

export async function cancelEvent(eventId: number): Promise<FormState> {
  return run((token) => cancel(token, eventId));
}

export async function retryRefunds(eventId: number): Promise<FormState> {
  return run((token) => retry(token, eventId));
}

export async function deleteTicketType(eventId: number, ticketTypeId: number): Promise<FormState> {
  return run((token) => deleteType(token, eventId, ticketTypeId));
}

export async function revokeInvitation(eventId: number, invitationId: number): Promise<FormState> {
  return run((token) => revoke(token, eventId, invitationId));
}

export async function removeStaff(eventId: number, userId: number): Promise<FormState> {
  return run((token) => remove(token, eventId, userId));
}

export async function addTicketType(eventId: number, _prev: FormState, formData: FormData): Promise<FormState> {
  const naira = Number(String(formData.get("price") ?? "").replace(/,/g, ""));
  const capacity = Number(formData.get("capacity"));
  if (!Number.isFinite(naira) || naira < 0 || !Number.isInteger(capacity) || capacity < 1) {
    return { error: "Enter a price (0 for free) and a capacity of at least 1." };
  }

  const state = await run((token) =>
    addType(token, eventId, {
      name: String(formData.get("name") ?? ""),
      price_kobo: Math.round(naira * 100),
      capacity,
      per_order_limit: Number(formData.get("per_order_limit") || 10),
    }),
  );
  return state.error ? state : { notice: "Ticket type added." };
}

export async function inviteStaff(eventId: number, _prev: FormState, formData: FormData): Promise<FormState> {
  const email = String(formData.get("email") ?? "").trim().slice(0, 254);
  const state = await run((token) => invite(token, eventId, { email, role: String(formData.get("role") ?? "") }));
  return state.error ? state : { notice: `Invitation sent to ${email}.` };
}
