import { type NextRequest, NextResponse } from "next/server";
import { scannerManifest } from "@/lib/api";
import { readDeviceToken } from "@/lib/session";

/** Same-origin proxy: the phone downloads its offline ticket list through here. */
export async function GET(request: NextRequest, ctx: RouteContext<"/scan/[eventId]/manifest">) {
  const eventId = Number((await ctx.params).eventId);
  const token = Number.isSafeInteger(eventId) && eventId > 0 ? await readDeviceToken(eventId) : null;
  if (!token) {
    return NextResponse.json({ code: "device_not_registered" }, { status: 401 });
  }

  const since = request.nextUrl.searchParams.get("since");
  const validSince = since && since.length <= 40 && !Number.isNaN(Date.parse(since)) ? since : null;

  const result = await scannerManifest(token, validSince);
  return NextResponse.json(result.body, { status: result.status, headers: { "Cache-Control": "no-store" } });
}
