import { type NextRequest, NextResponse } from "next/server";
import { scanTicket, scannerStatus } from "@/lib/api";
import { readDeviceToken } from "@/lib/session";

/**
 * Same-origin proxy for the scanner. The device token stays in its httpOnly
 * cookie; the browser only ever sends the QR text.
 */
function eventIdFrom(raw: string): number | null {
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function sameOrigin(request: NextRequest): boolean {
  // Belt and braces with the SameSite=Strict cookie: refuse cross-site posts.
  const origin = request.headers.get("origin");
  return origin === request.nextUrl.origin;
}

export async function POST(request: NextRequest, ctx: RouteContext<"/scan/[eventId]/check">) {
  const eventId = eventIdFrom((await ctx.params).eventId);
  if (!eventId || !sameOrigin(request)) {
    return NextResponse.json({ message: "Forbidden." }, { status: 403 });
  }

  const token = await readDeviceToken(eventId);
  if (!token) {
    return NextResponse.json({ message: "This device is not registered.", code: "device_not_registered" }, { status: 401 });
  }

  const body = (await request.json().catch(() => null)) as { payload?: unknown } | null;
  const payload = typeof body?.payload === "string" ? body.payload.slice(0, 500) : "";
  if (!payload) {
    return NextResponse.json({ message: "No code read." }, { status: 422 });
  }

  const result = await scanTicket(token, payload);
  return NextResponse.json(result.body, { status: result.status });
}

export async function GET(request: NextRequest, ctx: RouteContext<"/scan/[eventId]/check">) {
  const eventId = eventIdFrom((await ctx.params).eventId);
  const token = eventId ? await readDeviceToken(eventId) : null;
  if (!token) {
    return NextResponse.json({ code: "device_not_registered" }, { status: 401 });
  }

  const result = await scannerStatus(token);
  return NextResponse.json(result.body, { status: result.status });
}
