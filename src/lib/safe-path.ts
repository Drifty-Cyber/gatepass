/**
 * Only same-site relative paths, so ?next= cannot send people elsewhere.
 * Control characters are refused because URL parsers drop tabs and line
 * breaks: "/<tab>/evil.example" would become "//evil.example".
 */
export function safeNextPath(next: unknown, fallback = "/scan"): string {
  if (typeof next !== "string" || next.length > 200 || !/^\/(?!\/)[^\\\u0000-\u0020\u007f]*$/.test(next)) return fallback;
  const base = "http://site.invalid";
  try {
    const url = new URL(next, base);
    // Checked again after parsing: "/./" and "/../" can also leave a leading "//".
    return url.origin === base && !url.pathname.startsWith("//") ? url.pathname + url.search : fallback;
  } catch {
    return fallback;
  }
}
