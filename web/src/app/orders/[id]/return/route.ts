import { type NextRequest, NextResponse } from "next/server";
import { UUID_PATTERN, verifyPayment } from "@/lib/api";
import { readOrderToken } from "@/lib/order-cookie";

/**
 * Paystack sends the buyer here after checkout (?reference=...&trxref=...).
 * Those query values are ignored: anyone can type this URL, so the API asks
 * Paystack directly before issuing anything.
 */
export async function GET(request: NextRequest, ctx: RouteContext<"/orders/[id]/return">) {
  const { id } = await ctx.params;

  if (!UUID_PATTERN.test(id)) {
    return NextResponse.redirect(new URL("/", request.nextUrl.origin), 303);
  }

  const orderUrl = new URL(`/orders/${id.toLowerCase()}`, request.nextUrl.origin);

  const token = await readOrderToken(id);
  if (token && !(await verifyPayment(id, token).catch(() => false))) {
    orderUrl.searchParams.set("payment", "checking");
  }

  return NextResponse.redirect(orderUrl, 303);
}
