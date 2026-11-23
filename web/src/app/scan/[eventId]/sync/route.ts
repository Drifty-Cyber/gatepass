import { type NextRequest, NextResponse } from "next/server";
import { scannerSync } from "@/lib/api";
import { readDeviceToken } from "@/lib/session";

const MAX_BATCH = 200;

/** Same-origin proxy for uploading offline scans. */
export async function POST(request: NextRequest, ctx: RouteContext<"/scan/[eventId]/sync">) {
  const eventId = Number((await ctx.params).eventId);
  if (!Number.isSafeInteger(eventId) || eventId < 1 || request.headers.get("origin") !== request.nextUrl.origin) {
    return NextResponse.json({ message: "Forbidden." }, { status: 403 });
  }

  const token = await readDeviceToken(eventId);
  if (!token) {
    return NextResponse.json({ code: "device_not_registered" }, { status: 401 });
  }

  const body = (await request.json().catch(() => null)) as { scans?: unknown } | null;
  if (!Array.isArray(body?.scans) || body.scans.length === 0 || body.scans.length > MAX_BATCH) {
    return NextResponse.json({ message: "Send 1 to 200 scans." }, { status: 422 });
  }

  // Forward only the fields the API expects.
  const scans = body.scans.map((s) => {
    const scan = (s ?? {}) as Record<string, unknown>;
    return {
      client_scan_id: String(scan.client_scan_id ?? "").slice(0, 36),
      payload: String(scan.payload ?? "").slice(0, 500),
      scanned_at: String(scan.scanned_at ?? "").slice(0, 40),
      offline_result: String(scan.offline_result ?? "").slice(0, 20),
    };
  });

  const result = await scannerSync(token, scans);
  return NextResponse.json(result.body, { status: result.status });
}
