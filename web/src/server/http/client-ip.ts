import "server-only";
import { isIP } from "node:net";
import { isProduction } from "@/server/config";

/**
 * The visitor's address, or null when nothing trustworthy says what it is.
 *
 * Anyone can send X-Forwarded-For. Vercel overwrites it, so it is believed
 * there. Elsewhere TRUSTED_PROXY_HOPS says how many proxies of ours sit in
 * front of the app, and only the entry the outermost one added is used. It must
 * be set in production: without it all visitors would share one rate limit, and
 * a single one could lock everybody out.
 */
export function clientIp(headers: { get(name: string): string | null }): string | null {
  const chain = (headers.get("x-forwarded-for") ?? "").split(",").map((part) => part.trim()).filter(Boolean);
  if (process.env.VERCEL) return valid(chain[0]);
  if (isProduction() && !process.env.TRUSTED_PROXY_HOPS) {
    throw new Error("TRUSTED_PROXY_HOPS is not set. See web/.env.example.");
  }
  const hops = Number(process.env.TRUSTED_PROXY_HOPS ?? 0);
  return Number.isInteger(hops) && hops > 0 ? valid(chain.at(-hops)) : null;
}

const valid = (ip: string | undefined): string | null => (ip && isIP(ip) ? ip.toLowerCase() : null);
