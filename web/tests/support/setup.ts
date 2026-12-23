import { afterAll, beforeAll, beforeEach, vi } from "vitest";
import { testEnv } from "./env";

Object.assign(process.env, testEnv(process.env.VITEST_POOL_ID ?? "1"));

const { closeDb, db, tableNames, T } = await import("@/server/db/client");
const { migrate } = await import("@/server/db/migrate");
const { join, sql } = await import("@/server/db/sql");

beforeAll(async () => {
  await migrate();
});

beforeEach(async () => {
  Object.assign(process.env, testEnv(process.env.VITEST_POOL_ID ?? "1"));
  // No test may reach the network; a test that needs Paystack installs its own fake.
  vi.stubGlobal("fetch", vi.fn(async (url: unknown) => { throw new Error(`Unexpected request to ${String(url)}`); }));
  await db.run(sql`TRUNCATE ${join(tableNames.map((name) => T[name]))} RESTART IDENTITY CASCADE`);
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await closeDb();
});
