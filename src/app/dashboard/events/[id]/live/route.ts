import type { NextRequest } from "next/server";
import { readSession } from "@/lib/session";
import { requireRole } from "@/server/events/access";
import { respond } from "@/server/http/respond";
import { liveStats, liveToken } from "@/server/live/broadcast";

/**
 * Figures for the live counter, polled as a fallback. With ?token=1 it also
 * returns a short-lived pass for this event's private Realtime channel, or
 * null when Supabase is not configured. Both need a role on the event.
 */
export async function GET(request: NextRequest, ctx: RouteContext<"/dashboard/events/[id]/live">) {
  const id = Number((await ctx.params).id);
  const sessionToken = await readSession();
  return respond(async () => {
    await requireRole(sessionToken, id, "manage");
    const { admitted, sold, issued } = await liveStats(id);
    const wantsToken = request.nextUrl.searchParams.get("token") === "1";
    return { admitted, sold, issued, ...(wantsToken ? { realtime: liveToken(id) } : {}) };
  });
}
