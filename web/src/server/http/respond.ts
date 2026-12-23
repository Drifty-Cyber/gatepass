import "server-only";
import { NextResponse } from "next/server";
import { config } from "@/server/config";
import { safeEqual } from "@/server/crypto";
import { AppError } from "@/server/errors";

const NO_STORE = { "Cache-Control": "no-store, private" };

/** JSON answer for a route handler; expected refusals become their status. */
export async function respond(fn: () => Promise<unknown>): Promise<NextResponse> {
  try {
    return NextResponse.json(await fn(), { headers: NO_STORE });
  } catch (error) {
    if (error instanceof AppError) {
      const { status, message, code, details } = error;
      const retry = details?.retry_after;
      return NextResponse.json({ message, code }, { status, headers: { ...NO_STORE, ...(typeof retry === "number" ? { "Retry-After": String(retry) } : {}) } });
    }
    console.error("Request failed:", error);
    return NextResponse.json({ message: "Something went wrong. Please try again." }, { status: 500, headers: NO_STORE });
  }
}

/** For endpoints a scheduler calls. With no secret configured nobody gets in. */
export function requireCronSecret(request: Request): void {
  const secret = config.cronSecret();
  const given = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!secret || secret.length < 32 || !given || !safeEqual(given, secret)) {
    throw new AppError(401, "Unauthorised.");
  }
}
