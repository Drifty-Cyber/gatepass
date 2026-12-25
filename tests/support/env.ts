/**
 * Settings for tests. TEST_DATABASE_URL may point elsewhere, but only ever at
 * a database whose name ends in "_test": the tests empty every table.
 */
export function testEnv(worker: string): Record<string, string> {
  const url = process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:5432/gatepass_next_test";
  if (!new URL(url).pathname.endsWith("_test")) throw new Error("Tests only run against a database named *_test.");
  return {
    DATABASE_URL: url,
    DATABASE_SCHEMA: `${process.env.TEST_SCHEMA_PREFIX ?? "gatepass_w"}${worker}`,
    DATABASE_POOL_MAX: "5",
    // Fixed values for tests only; they protect nothing.
    APP_KEY: Buffer.alloc(32, 7).toString("base64"),
    APP_URL: "https://gatepass.test",
    CRON_SECRET: "test-cron-secret-0123456789-abcdefgh",
    PAYSTACK_SECRET_KEY: "sk_test_unit",
    PAYSTACK_BASE_URL: "https://paystack.invalid",
    TRUSTED_PROXY_HOPS: "1",
  };
}
