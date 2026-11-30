import { type NextRequest, NextResponse } from "next/server";
import { readSession } from "@/lib/session";

/**
 * Private channel sign-off for the live dashboard. The browser's websocket
 * client asks here; this server adds the organiser's token (from the httpOnly
 * cookie) and asks the API, which checks the user's role on the event.
 */
const SOCKET_ID = /^\d{1,20}\.\d{1,20}$/;
const CHANNEL = /^private-events\.\d{1,12}\.live$/;

export async function POST(request: NextRequest) {
  if (request.headers.get("origin") !== request.nextUrl.origin) {
    return NextResponse.json({ message: "Forbidden." }, { status: 403 });
  }

  const token = await readSession();
  if (!token) {
    return NextResponse.json({ message: "Unauthorised." }, { status: 401 });
  }

  const body = (await request.json().catch(() => null)) as { socket_id?: unknown; channel_name?: unknown } | null;
  const socketId = typeof body?.socket_id === "string" ? body.socket_id : "";
  const channel = typeof body?.channel_name === "string" ? body.channel_name : "";
  if (!SOCKET_ID.test(socketId) || !CHANNEL.test(channel)) {
    return NextResponse.json({ message: "Bad request." }, { status: 422 });
  }

  // GATEPASS_API_URL ends in /api/v1; channel auth lives at /api/broadcasting/auth.
  const apiRoot = (process.env.GATEPASS_API_URL ?? "").replace(/\/+$/, "").replace(/\/v1$/, "");
  if (!apiRoot) {
    return NextResponse.json({ message: "Live updates are not configured." }, { status: 503 });
  }
  const response = await fetch(`${apiRoot}/broadcasting/auth`, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ socket_id: socketId, channel_name: channel }),
    cache: "no-store",
  });

  const text = await response.text();
  return new NextResponse(text, { status: response.status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}
