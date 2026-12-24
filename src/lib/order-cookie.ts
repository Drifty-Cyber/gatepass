import "server-only";
import { cookies } from "next/headers";
import { UUID_PATTERN } from "@/lib/types";

const MAX_AGE_SECONDS = 60 * 60 * 24 * 30;

function cookieName(orderId: string): string {
  return `gp_order_${orderId.toLowerCase()}`;
}

/**
 * The order token proves the buyer owns the order. It lives in an httpOnly
 * cookie scoped to that order's page, so browser scripts cannot read it.
 */
export async function rememberOrderToken(orderId: string, token: string): Promise<void> {
  if (!UUID_PATTERN.test(orderId)) {
    throw new Error("Invalid order id");
  }

  (await cookies()).set(cookieName(orderId), token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: `/orders/${orderId.toLowerCase()}`,
    maxAge: MAX_AGE_SECONDS,
  });
}

export async function readOrderToken(orderId: string): Promise<string | null> {
  if (!UUID_PATTERN.test(orderId)) {
    return null;
  }

  const value = (await cookies()).get(cookieName(orderId))?.value;
  return value && /^[a-f0-9]{64}$/.test(value) ? value : null;
}
