import type { NextRequest } from "next/server";
import { readDeviceToken } from "@/lib/session";
import { AppError, forbidden } from "@/server/errors";
import { readJson } from "@/server/http/body";
import { respond } from "@/server/http/respond";
import { sameOrigin } from "@/server/http/same-origin";
import { eventIdFrom, noDevice } from "@/server/scanning/request";
import { scannerMe } from "@/server/scanning/devices";
import { scanTicket } from "@/server/scanning/scan";

/** The device token stays in its httpOnly cookie; the browser only sends the QR text. */
export async function POST(request: NextRequest, ctx: RouteContext<"/scan/[eventId]/check">) {
  const eventId = eventIdFrom((await ctx.params).eventId);
  const token = eventId ? await readDeviceToken(eventId) : null;
  return respond(async () => {
    // Belt and braces with the SameSite=Strict cookie: refuse cross-site posts.
    if (!sameOrigin(request)) throw forbidden("Forbidden.");
    if (!token) throw noDevice();
    const body = (await readJson(request, 4_000)) as { payload?: unknown } | null;
    const payload = typeof body?.payload === "string" ? body.payload.slice(0, 500) : "";
    if (!payload) throw new AppError(422, "No code read.");
    return scanTicket(token, payload);
  });
}

export async function GET(_request: NextRequest, ctx: RouteContext<"/scan/[eventId]/check">) {
  const eventId = eventIdFrom((await ctx.params).eventId);
  const token = eventId ? await readDeviceToken(eventId) : null;
  return respond(async () => {
    if (!token) throw noDevice();
    return scannerMe(token);
  });
}
