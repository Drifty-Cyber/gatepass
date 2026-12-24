import "server-only";
import { cacheLife } from "next/cache";
import { type PublicEvent, SLUG_PATTERN } from "@/lib/types";
import { publicEvent } from "@/server/events/public";

/**
 * Null when the event does not exist or is not public. Cached for a short time
 * so popular event pages do not hit the database on every view; checkout
 * re-checks availability, so slightly stale numbers are safe.
 */
export async function getPublicEvent(slug: string): Promise<PublicEvent | null> {
  "use cache";
  cacheLife({ stale: 30, revalidate: 30, expire: 300 });
  return SLUG_PATTERN.test(slug) ? publicEvent(slug) : null;
}
