import { afterEach, describe, expect, it } from "vitest";
import pg from "pg";
import { config } from "@/server/config";
import { decrypt, encrypt } from "@/server/crypto";
import { db, T } from "@/server/db/client";
import { identifier, join, sql } from "@/server/db/sql";
import { clientIp } from "@/server/http/client-ip";
import { requireCronSecret } from "@/server/http/respond";
import { type Limit, rateLimit } from "@/server/rate-limit";

afterEach(() => void delete process.env.VERCEL);

describe("encryption", () => {
  it("round trips and uses a fresh nonce each time", () => {
    const a = encrypt("secret ✓", "field");
    expect(a).not.toBe(encrypt("secret ✓", "field"));
    expect(a).not.toContain("secret");
    expect(decrypt(a, "field")).toBe("secret ✓");
    expect(decrypt(encrypt("", "field"), "field")).toBe("");
  });

  it("refuses ciphertext moved to another field", () => {
    expect(() => decrypt(encrypt("secret", "orders.access_token"), "jobs.payload.secret")).toThrow();
  });

  it("refuses any tampering, truncation or unknown format", () => {
    const value = encrypt("secret", "field");
    const raw = Buffer.from(value.slice(3), "base64url");
    for (let i = 0; i < raw.length; i++) {
      const copy = Buffer.from(raw);
      copy[i] ^= 1;
      expect(() => decrypt(`v1.${copy.toString("base64url")}`, "field")).toThrow();
    }
    for (const bad of [value.slice(0, -4), "v2." + value.slice(3), "secret", "v1.", ""]) expect(() => decrypt(bad, "field")).toThrow();
  });

  it("cannot be read with another app key", () => {
    const value = encrypt("secret", "field");
    process.env.APP_KEY = Buffer.alloc(32, 8).toString("base64");
    expect(() => decrypt(value, "field")).toThrow();
  });
});

describe("client address", () => {
  const ip = (chain: string) => clientIp(new Headers({ "x-forwarded-for": chain }));

  it("takes only the entry added by the outermost trusted proxy", () => {
    expect(ip("6.6.6.6, 203.0.113.9")).toBe("203.0.113.9");
    process.env.TRUSTED_PROXY_HOPS = "2";
    expect(ip("6.6.6.6, 203.0.113.9, 10.0.0.1")).toBe("203.0.113.9");
    expect(ip("203.0.113.9")).toBeNull();
  });

  it.each(["0", "", "-1", "1.5", "abc"])("trusts nothing when the hop count is %j", (hops) => {
    process.env.TRUSTED_PROXY_HOPS = hops;
    expect(ip("203.0.113.9")).toBeNull();
  });

  it("takes the first entry on Vercel, which overwrites the header", () => {
    process.env.VERCEL = "1";
    process.env.TRUSTED_PROXY_HOPS = "0";
    expect(ip("2001:DB8::1, 10.0.0.1")).toBe("2001:db8::1");
  });

  it("returns null for junk or a missing header", () => {
    expect(ip("evil, <script>")).toBeNull();
    expect(clientIp(new Headers())).toBeNull();
  });
});

describe("rate limits", () => {
  const limit = (key: string, max = 3): Limit => ({ name: "t", key, max, seconds: 60 });

  it("refuses past the maximum and opens again when the window ends", async () => {
    for (let i = 0; i < 3; i++) await rateLimit(limit("a"));
    await expect(rateLimit(limit("a"))).rejects.toMatchObject({ status: 429, details: { retry_after: expect.any(Number) } });
    await rateLimit(limit("b"));
    await db.run(sql`UPDATE ${T.rate_limits} SET expires_at = now() - interval '1 second'`);
    await rateLimit(limit("a"));
  });

  it("does not extend the window on refused attempts", async () => {
    await rateLimit(limit("a", 1));
    await db.run(sql`UPDATE ${T.rate_limits} SET expires_at = now() + interval '5 seconds'`);
    await expect(rateLimit(limit("a", 1))).rejects.toMatchObject({ details: { retry_after: 5 } });
  });

  it("stores no emails or addresses", async () => {
    await rateLimit(limit("someone@example.com|203.0.113.9"));
    expect(JSON.stringify(await db.rows(sql`SELECT * FROM ${T.rate_limits}`))).not.toMatch(/someone|203\.0/);
  });

  it("holds across separate connections", async () => {
    const results = await Promise.allSettled(Array.from({ length: 25 }, () => rateLimit(limit("burst", 7))));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(7);
    const other = new pg.Client({ connectionString: config.databaseUrl() });
    await other.connect();
    const { rows } = await other.query(`SELECT hits FROM "${config.schema()}".rate_limits`);
    await other.end();
    expect(rows).toEqual([{ hits: 25 }]);
  });
});

describe("the cron secret", () => {
  const request = (value?: string) => new Request("https://gatepass.test", { headers: value ? { authorization: value } : {} });
  const long = "s".repeat(32);

  it("admits only the exact bearer token", () => {
    process.env.CRON_SECRET = long;
    expect(() => requireCronSecret(request(`Bearer ${long}`))).not.toThrow();
    for (const bad of [undefined, long, `bearer ${long}`, `Bearer ${long}s`, `Bearer ${long.slice(1)}`, "Bearer "]) {
      expect(() => requireCronSecret(request(bad))).toThrow("Unauthorised");
    }
  });

  it.each(["", "   ", "short", "s".repeat(31)])("lets nobody in when the configured secret is %j", (secret) => {
    process.env.CRON_SECRET = secret;
    expect(() => requireCronSecret(request(`Bearer ${secret}`))).toThrow("Unauthorised");
  });
});

describe("the sql helper", () => {
  it("binds every value as a parameter, however nested", () => {
    const evil = "x'; DROP TABLE users; --";
    const query = sql`SELECT ${evil} WHERE ${join([sql`a = ${evil}`, sql`b = ${[evil]}`], " AND ")}`.toQuery();
    expect(query.text).toBe("SELECT $1 WHERE a = $2 AND b = $3");
    expect(query.values).toEqual([evil, evil, [evil]]);
  });

  it("treats an object shaped like a fragment as a value", () => {
    const forged = { strings: ["1; DROP TABLE users"], values: [] };
    expect(sql`SELECT ${forged}`.toQuery()).toEqual({ text: "SELECT $1", values: [forged] });
  });

  it("refuses undefined values, empty lists and odd identifiers", () => {
    expect(() => sql`SELECT ${undefined}`.toQuery()).toThrow();
    expect(() => join([])).toThrow();
    for (const name of ['a"; --', "A", "a.b", "", "1a"]) expect(() => identifier(name)).toThrow();
  });

  it("does not run injected text against the database", async () => {
    const evil = "'; DROP TABLE users; --";
    expect(await db.row(sql`SELECT ${evil}::text AS v`)).toEqual({ v: evil });
    await db.run(sql`SELECT count(*) FROM ${T.users}`);
  });
});

describe("the database schema", () => {
  it.each(["public", "PUBLIC", "pg_catalog", "a-b", 'x"; DROP', "1abc", "a".repeat(42)])("refuses %j as the schema", (name) => {
    process.env.DATABASE_SCHEMA = name;
    expect(() => config.schema()).toThrow();
  });

  it("has row level security on every table", async () => {
    const tables = await db.rows<{ name: string; secured: boolean }>(sql`
      SELECT c.relname AS name, c.relrowsecurity AS secured FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ${config.schema()} AND c.relkind IN ('r', 'p')`);
    expect(tables.length).toBeGreaterThanOrEqual(19);
    expect(tables.filter((t) => !t.secured)).toEqual([]);
  });

  it("is not usable by the public role", async () => {
    const row = await db.row<{ usable: boolean }>(sql`
      SELECT EXISTS (SELECT 1 FROM pg_namespace n, aclexplode(n.nspacl) a WHERE n.nspname = ${config.schema()} AND a.grantee = 0) AS usable`);
    expect(row!.usable).toBe(false);
  });
});
