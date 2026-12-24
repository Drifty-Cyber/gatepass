import "server-only";

/**
 * Refuses requests another site's page made with this visitor's cookies.
 * Compared with the Host header, which a browser sets itself, so it also
 * holds behind a proxy where the app does not know its public address.
 */
export function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  try {
    return !!origin && new URL(origin).host === request.headers.get("host");
  } catch {
    return false;
  }
}
