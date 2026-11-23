import "server-only";
import { cacheLife } from "next/cache";

export type SalesState = "on_sale" | "not_started" | "ended" | "sold_out" | "cancelled";

export type PublicTicketType = {
  id: number;
  name: string;
  description: string | null;
  price_kobo: number;
  sales_state: SalesState;
  remaining: number | null;
  max_per_order: number;
  sales_starts_at: string | null;
  sales_ends_at: string | null;
};

export type PublicEvent = {
  slug: string;
  title: string;
  description: string | null;
  venue_name: string;
  venue_address: string | null;
  starts_at: string;
  ends_at: string;
  timezone: string;
  currency: string;
  status: "published" | "cancelled";
  organiser_name: string;
  ticket_types: PublicTicketType[];
};

const SLUG_PATTERN = /^[a-z0-9-]{1,80}$/;

function apiBaseUrl(): string {
  const url = process.env.GATEPASS_API_URL;
  if (!url) {
    throw new Error("GATEPASS_API_URL is not set");
  }
  return url.replace(/\/+$/, "");
}

/**
 * Returns null when the event does not exist or is not public. Cached for a
 * short time so popular event pages do not hit the API on every view;
 * checkout re-checks availability, so slightly stale numbers are safe.
 */
export async function getPublicEvent(slug: string): Promise<PublicEvent | null> {
  "use cache";
  cacheLife({ stale: 30, revalidate: 30, expire: 300 });

  // Validate before building the URL so a crafted slug cannot change the path.
  if (!SLUG_PATTERN.test(slug)) {
    return null;
  }

  const response = await fetch(`${apiBaseUrl()}/events/${encodeURIComponent(slug)}`, {
    headers: { Accept: "application/json" },
  });

  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`Event API returned ${response.status}`);
  }

  const body = (await response.json()) as { data: PublicEvent };
  return body.data;
}
