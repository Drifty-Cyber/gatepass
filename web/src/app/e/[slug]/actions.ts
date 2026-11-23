"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { createOrder, SLUG_PATTERN } from "@/lib/api";
import { rememberOrderToken } from "@/lib/order-cookie";

export type CheckoutState =
  | { status: "idle" }
  | {
      status: "error";
      message: string;
      fieldErrors?: Record<string, string>;
      /** True when the request may not have reached the API, so a retry must reuse the same key. */
      keepKey: boolean;
      /** Set when a ticket type ran short, so the form can lower its quantity. */
      shortage?: { ticketTypeId: number; remaining: number };
    };

const KEY_PATTERN = /^[A-Za-z0-9_-]{16,100}$/;
const MAX_TICKETS = 20;

/**
 * Server Functions are public endpoints, so every field is re-validated here
 * even though the API validates again.
 */
export async function reserveTickets(slug: string, _prev: CheckoutState, formData: FormData): Promise<CheckoutState> {
  const key = String(formData.get("idempotency_key") ?? "");
  const buyerName = String(formData.get("buyer_name") ?? "").trim();
  const buyerEmail = String(formData.get("buyer_email") ?? "").trim();

  if (!SLUG_PATTERN.test(slug) || !KEY_PATTERN.test(key)) {
    return { status: "error", message: "This form has expired. Please reload the page.", keepKey: false };
  }

  const items: { ticket_type_id: number; quantity: number }[] = [];
  for (const [field, value] of formData.entries()) {
    const match = /^qty_(\d{1,10})$/.exec(field);
    const quantity = Number(value);
    if (match && Number.isInteger(quantity) && quantity > 0 && quantity <= MAX_TICKETS) {
      items.push({ ticket_type_id: Number(match[1]), quantity });
    }
  }

  const fieldErrors: Record<string, string> = {};
  if (items.length === 0) fieldErrors.items = "Choose at least one ticket.";
  if (buyerName.length < 2 || buyerName.length > 120) fieldErrors.buyer_name = "Enter your full name.";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(buyerEmail) || buyerEmail.length > 254) {
    fieldErrors.buyer_email = "Enter a valid email address.";
  }
  if (Object.keys(fieldErrors).length > 0) {
    return { status: "error", message: "Please check the highlighted fields.", fieldErrors, keepKey: true };
  }

  const requestHeaders = await headers();
  const clientIp = requestHeaders.get("x-forwarded-for")?.split(",")[0]?.trim() || null;

  let result: Awaited<ReturnType<typeof createOrder>>;
  try {
    result = await createOrder(slug, { buyer_name: buyerName, buyer_email: buyerEmail, items }, key, clientIp);
  } catch {
    return {
      status: "error",
      message: "We could not reach the ticket service. Please try again; you will not be charged twice.",
      keepKey: true,
    };
  }

  if (!result.ok) {
    const apiFieldErrors: Record<string, string> = {};
    for (const [field, messages] of Object.entries(result.error.fieldErrors ?? {})) {
      apiFieldErrors[field.startsWith("items") ? "items" : field] = messages[0];
    }

    return {
      status: "error",
      message: result.error.status === 429 && !result.error.code
        ? "Too many attempts. Please wait a minute and try again."
        : result.error.message,
      fieldErrors: apiFieldErrors,
      keepKey: false,
      shortage: shortageFrom(result.error.code, result.error.details),
    };
  }

  await rememberOrderToken(result.order.id, result.order.access_token ?? "");
  redirect(`/orders/${result.order.id}`);
}

function shortageFrom(code: string | undefined, details: Record<string, unknown> | undefined) {
  const ticketTypeId = Number(details?.ticket_type_id);
  const remaining = Number(details?.remaining);

  return code === "sold_out" && Number.isInteger(ticketTypeId) && Number.isInteger(remaining)
    ? { ticketTypeId, remaining: Math.max(0, remaining) }
    : undefined;
}
