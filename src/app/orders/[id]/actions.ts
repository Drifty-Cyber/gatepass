"use server";

import { refresh } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { readOrderToken, rememberOrderToken } from "@/lib/order-cookie";
import { isPaystackCheckoutUrl, UUID_PATTERN } from "@/lib/types";
import * as orders from "@/server/checkout/orders";
import { attempt } from "@/server/errors";
import { clientIp } from "@/server/http/client-ip";

const NOT_LINKED = { error: "This order is not linked to this browser." };

export async function cancelHold(orderId: string): Promise<{ error?: string }> {
  // The token comes from the buyer's own httpOnly cookie, never from the form.
  const token = UUID_PATTERN.test(orderId) ? await readOrderToken(orderId) : null;
  if (!token) return NOT_LINKED;

  const ip = clientIp(await headers());
  const result = await attempt(() => orders.cancelOrder(orderId, token, ip));
  if (!result.ok) return { error: result.error.message };

  refresh();
  return {};
}

export async function payForOrder(orderId: string): Promise<{ error?: string }> {
  const token = UUID_PATTERN.test(orderId) ? await readOrderToken(orderId) : null;
  if (!token) return NOT_LINKED;

  const ip = clientIp(await headers());
  const result = await attempt(() => orders.payForOrder(orderId, token, ip));
  if (!result.ok) return { error: result.error.message };

  const { authorizationUrl } = result.data;
  if (authorizationUrl === null) {
    // Free order: already confirmed.
    refresh();
    return {};
  }

  // Checked when it was stored too; a redirect target is worth checking twice.
  if (!isPaystackCheckoutUrl(authorizationUrl)) {
    return { error: "Payment could not be started. Please try again." };
  }
  redirect(authorizationUrl);
}

/**
 * Links an order to this browser using the token from the tickets email. The
 * token must open the order before the cookie is set.
 */
export async function claimOrder(orderId: string, token: string): Promise<{ ok: boolean }> {
  if (!UUID_PATTERN.test(orderId) || typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) {
    return { ok: false };
  }
  const ip = clientIp(await headers());
  const result = await attempt(() => orders.getOrder(orderId, token, ip));
  if (!result.ok) return { ok: false };

  await rememberOrderToken(orderId, token);
  return { ok: true };
}
