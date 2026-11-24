import { NextResponse } from "next/server";
import { call, type EventStats } from "@/lib/organiser-api";
import { readSession } from "@/lib/session";

/** Polling fallback for the live counter when the websocket is unavailable. */
export async function GET(_request: Request, ctx: RouteContext<"/dashboard/events/[id]/live">) {
  const id = Number((await ctx.params).id);
  const token = await readSession();
  if (!token || !Number.isSafeInteger(id) || id < 1) {
    return NextResponse.json({ message: "Unauthorised." }, { status: 401 });
  }

  const result = await call<EventStats>(token, "GET", `/organiser/events/${id}/stats`);
  if (!result.ok) {
    return NextResponse.json({ message: result.error.message }, { status: result.error.status });
  }

  const { totals } = result.data;
  return NextResponse.json(
    { admitted: totals.admitted, sold: totals.sold, issued: totals.sold },
    { headers: { "Cache-Control": "no-store" } },
  );
}
