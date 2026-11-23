"use server";

import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { cancelOrder, getOrder, isPaystackCheckoutUrl, startPayment, UUID_PATTERN } from "@/lib/api";
import { readOrderToken, rememberOrderToken } from "@/lib/order-cookie";

export async function cancelHold(orderId: string): Promise<{ error?: string }> {
  if (!UUID_PATTERN.test(orderId)) {
    return { error: "Unknown order." };
  }

  // The token comes from the buyer's own httpOnly cookie, never from the form.
  const token = await readOrderToken(orderId);
  if (!token) {
    return { error: "This order is not linked to this browser." };
  }

  const result = await cancelOrder(orderId, token);
  if (!result.ok) {
    return { error: result.error?.message ?? "Could not cancel this order." };
  }

  refresh();
  return {};
}

export async function payForOrder(orderId: string): Promise<{ error?: string }> {
  const token = UUID_PATTERN.test(orderId) ? await readOrderToken(orderId) : null;
  if (!token) {
    return { error: "This order is not linked to this browser." };
  }

  const result = await startPayment(orderId, token);
  if (!result.ok) {
    return { error: result.error.message };
  }

  if (result.authorizationUrl === null) {
    // Free order: already confirmed.
    refresh();
    return {};
  }

  // Never redirect to a URL we did not expect, even one from our own API.
  if (!isPaystackCheckoutUrl(result.authorizationUrl)) {
    return { error: "Payment could not be started. Please try again." };
  }

  redirect(result.authorizationUrl);
}

/**
 * Links an order to this browser using the token from the tickets email.
 * The token is checked against the API before the cookie is set.
 */
export async function claimOrder(orderId: string, token: string): Promise<{ ok: boolean }> {
  if (!UUID_PATTERN.test(orderId) || !/^[a-f0-9]{64}$/.test(token)) {
    return { ok: false };
  }

  const order = await getOrder(orderId, token);
  if (!order) {
    return { ok: false };
  }

  await rememberOrderToken(orderId, token);
  return { ok: true };
}
