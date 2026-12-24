import { type NextRequest, NextResponse } from "next/server";

/**
 * Signed-out visitors to staff pages get a real 307 to the sign-in page
 * before anything renders. Pages still check the session themselves (this
 * only looks for the cookie; the server decides there whether the token is valid).
 */
export function proxy(request: NextRequest) {
  if (request.cookies.has("gp_session")) {
    return NextResponse.next();
  }

  const login = new URL("/login", request.url);
  login.searchParams.set("next", request.nextUrl.pathname);
  return NextResponse.redirect(login, 307);
}

export const config = {
  // /scan/<id> is left out: a registered phone works with its device cookie alone.
  matcher: ["/dashboard", "/dashboard/:path*", "/scan", "/verify-email"],
};
