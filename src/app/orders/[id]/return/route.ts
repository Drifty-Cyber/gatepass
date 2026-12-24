import type { NextRequest } from "next/server";
import { readOrderToken } from "@/lib/order-cookie";
import { UUID_PATTERN } from "@/lib/types";
import { verifyOrder } from "@/server/checkout/orders";
import { clientIp } from "@/server/http/client-ip";

/** Includes sending the tickets email, with quick retries, after the redirect. */
export const maxDuration = 180;

/** Relative, so it is right whatever address or proxy the buyer came through. */
const goTo = (path: string) => new Response(null, { status: 303, headers: { Location: path, "Cache-Control": "no-store" } });

/**
 * Paystack sends the buyer here after checkout (?reference=...&trxref=...).
 * Those query values are ignored: anyone can type this URL, so the server asks
 * Paystack directly before issuing anything.
 */
export async function GET(request: NextRequest, ctx: RouteContext<"/orders/[id]/return">) {
  const { id } = await ctx.params;
  if (!UUID_PATTERN.test(id)) return goTo("/");

  const token = await readOrderToken(id);
  const order = token ? await verifyOrder(id, token, clientIp(request.headers)).catch(() => null) : undefined;
  // Not confirmed yet, or Paystack did not answer: the page keeps checking.
  const waiting = order === null || order?.payment_status === "initialized";
  return goTo(`/orders/${id.toLowerCase()}${waiting ? "?payment=checking" : ""}`);
}
