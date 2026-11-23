"use server";

import { refresh } from "next/cache";
import { cancelOrder, UUID_PATTERN } from "@/lib/api";
import { readOrderToken } from "@/lib/order-cookie";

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
