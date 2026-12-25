import type { NextRequest } from "next/server";
import { readDeviceToken } from "@/lib/session";
import { forbidden } from "@/server/errors";
import { readJson } from "@/server/http/body";
import { respond } from "@/server/http/respond";
import { sameOrigin } from "@/server/http/same-origin";
import { eventIdFrom, noDevice } from "@/server/scanning/request";
import { syncScans } from "@/server/scanning/sync";

export const maxDuration = 60;

/** 200 scans of the longest accepted size, with room to spare. */
const MAX_BYTES = 250_000;

/** Uploads scans a phone made with no connection. */
export async function POST(request: NextRequest, ctx: RouteContext<"/scan/[eventId]/sync">) {
  const eventId = eventIdFrom((await ctx.params).eventId);
  const token = eventId ? await readDeviceToken(eventId) : null;
  return respond(async () => {
    if (!sameOrigin(request)) throw forbidden("Forbidden.");
    if (!token) throw noDevice();
    const body = (await readJson(request, MAX_BYTES)) as { scans?: unknown } | null;
    return syncScans(token, body?.scans);
  });
}
