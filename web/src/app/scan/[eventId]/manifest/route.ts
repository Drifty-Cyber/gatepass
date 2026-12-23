import type { NextRequest } from "next/server";
import { readDeviceToken } from "@/lib/session";
import { respond } from "@/server/http/respond";
import { manifest } from "@/server/scanning/manifest";
import { eventIdFrom, noDevice } from "@/server/scanning/request";

/** The phone downloads its offline ticket list here, then only what changed since. */
export async function GET(request: NextRequest, ctx: RouteContext<"/scan/[eventId]/manifest">) {
  const eventId = eventIdFrom((await ctx.params).eventId);
  const token = eventId ? await readDeviceToken(eventId) : null;
  return respond(async () => {
    if (!token) throw noDevice();
    const since = request.nextUrl.searchParams.get("since");
    const valid = since && since.length <= 40 && !Number.isNaN(Date.parse(since)) ? since : null;
    return manifest(token, valid);
  });
}
