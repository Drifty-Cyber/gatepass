import { generateKeyPairSync, verify } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { safeNextPath } from "@/lib/safe-path";
import { readJson, readLimited } from "@/server/http/body";
import { clientIp } from "@/server/http/client-ip";
import { sameOrigin } from "@/server/http/same-origin";
import { liveToken } from "@/server/live/broadcast";
import { limits, rateLimit } from "@/server/rate-limit";

afterEach(() => vi.unstubAllEnvs());

describe("redirects after sign-in", () => {
  it("keeps paths on this site", () => {
    expect(safeNextPath("/dashboard/events/3?q=a")).toBe("/dashboard/events/3?q=a");
  });

  it.each(["//evil.example", "/\t/evil.example", "/\n/evil.example", "/\\evil.example", "/.//evil.example", "/x/..//evil.example", "https://evil.example", "javascript:alert(1)", "", null, ["/a"], "/" + "a".repeat(300)])(
    "refuses %j",
    (next) => expect(safeNextPath(next)).toBe("/scan"),
  );
});

describe("requests", () => {
  const post = (headers: Record<string, string>, body = "{}") => new Request("http://app.test/x", { method: "POST", headers, body });

  it("accepts posts from this site only", () => {
    expect(sameOrigin(post({ host: "app.test", origin: "http://app.test" }))).toBe(true);
    expect(sameOrigin(post({ host: "app.test", origin: "http://evil.test" }))).toBe(false);
    expect(sameOrigin(post({ host: "app.test", origin: "null" }))).toBe(false);
    expect(sameOrigin(post({ host: "app.test" }))).toBe(false);
  });

  it("stops reading a body that is too big, even with no declared length", async () => {
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1000;
        controller.enqueue(new Uint8Array(1000));
      },
    });
    const request = new Request("http://app.test/x", { method: "POST", body: endless, duplex: "half" } as RequestInit);
    await expect(readLimited(request, 5000)).rejects.toMatchObject({ status: 413 });
    expect(sent).toBeLessThan(20_000);
    expect(await readJson(post({}, "not json"), 100)).toBeNull();
  });

  it("believes a forwarded address only from a proxy it was told about", () => {
    const headers = new Headers({ "x-forwarded-for": "6.6.6.6, 1.2.3.4" });
    vi.stubEnv("VERCEL", "");
    vi.stubEnv("TRUSTED_PROXY_HOPS", "");
    expect(clientIp(headers)).toBeNull();
    vi.stubEnv("TRUSTED_PROXY_HOPS", "1");
    expect(clientIp(headers)).toBe("1.2.3.4");
  });

  it("refuses to run in production without knowing its proxies", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL", "");
    vi.stubEnv("TRUSTED_PROXY_HOPS", "");
    expect(() => clientIp(new Headers())).toThrow("TRUSTED_PROXY_HOPS");
  });
});

describe("login limits", () => {
  it("does not let refused requests from one address use up a victim's allowance", async () => {
    const victim = "victim@example.com";
    for (let i = 0; i < 40; i++) await rateLimit(...limits.login(victim, "9.9.9.9")).catch(() => {});
    await expect(rateLimit(...limits.login(victim, "8.8.8.8"))).resolves.toBeUndefined();
  });
});

describe("live counter token", () => {
  it("opens one channel for ten minutes, with no more rights than the public key", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    vi.stubEnv("SUPABASE_URL", "https://project.supabase.co");
    vi.stubEnv("SUPABASE_PUBLISHABLE_KEY", "sb_publishable_test");
    vi.stubEnv("SUPABASE_SECRET_KEY", "sb_secret_test");
    vi.stubEnv("SUPABASE_JWT_SIGNING_KEY", JSON.stringify({ ...privateKey.export({ format: "jwk" }), kid: "test", alg: "ES256" }));
    const live = liveToken(7)!;
    const [header, body, signature] = live.token.split(".");
    const claims = JSON.parse(Buffer.from(body, "base64url").toString());
    expect(claims).toMatchObject({ role: "anon", gp_topic: live.topic });
    expect(claims.sub).toBeUndefined();
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
    expect(verify("sha256", Buffer.from(`${header}.${body}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"))).toBe(true);
    expect(JSON.stringify(live)).not.toContain("sb_secret");
  });

  it("is off without Supabase settings", () => {
    vi.stubEnv("SUPABASE_URL", "");
    expect(liveToken(7)).toBeNull();
  });
});
