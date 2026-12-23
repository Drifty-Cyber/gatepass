import "server-only";

/**
 * Every server setting, read when it is used rather than when the module
 * loads, so `next build` needs no secrets and tests can change values.
 */
function text(name: string): string | null {
  const value = process.env[name]?.trim();
  return value ? value : null;
}

function required(name: string): string {
  const value = text(name);
  if (!value) throw new Error(`${name} is not set. See web/.env.example.`);
  return value;
}

export const isProduction = (): boolean => process.env.NODE_ENV === "production";

/** Vercel previews also run with NODE_ENV=production, but must never move real money. */
export const allowsLivePayments = (): boolean => (process.env.VERCEL_ENV ? process.env.VERCEL_ENV === "production" : isProduction());

const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,40}$/;

export const config = {
  databaseUrl: () => required("DATABASE_URL"),

  /** Postgres schema that holds every Gatepass table. Never "public". */
  schema(): string {
    const schema = text("DATABASE_SCHEMA") ?? "gatepass";
    if (!SCHEMA_NAME.test(schema) || schema === "public" || schema.startsWith("pg_")) {
      throw new Error("DATABASE_SCHEMA must be a plain lower-case name other than public.");
    }
    return schema;
  },

  /** PEM certificate authority for the database, with "\n" allowed for line breaks. */
  databaseCa: () => text("DATABASE_CA_CERT")?.replaceAll("\\n", "\n") ?? null,

  poolMax(): number {
    const max = Number(text("DATABASE_POOL_MAX") ?? 5);
    return Number.isInteger(max) && max >= 1 && max <= 50 ? max : 5;
  },

  /** 32 random bytes, base64. Encrypts signing keys and order tokens, and keys HMACs. */
  appKey(): Buffer {
    const key = Buffer.from(required("APP_KEY").replace(/^base64:/, ""), "base64");
    if (key.length !== 32) throw new Error("APP_KEY must be 32 bytes encoded as base64.");
    return key;
  },

  /** Public origin of the site, used in emails and Paystack return links. */
  appUrl(): string {
    const fallback = isProduction() ? null : "http://localhost:3104";
    const url = text("APP_URL") ?? fallback;
    if (!url) throw new Error("APP_URL is not set. See web/.env.example.");
    return new URL(url).origin;
  },

  cronSecret: () => text("CRON_SECRET"),

  sessionMinutes: () => 60 * 24 * 7,

  paystack: () => ({
    secretKey: text("PAYSTACK_SECRET_KEY"),
    baseUrl: text("PAYSTACK_BASE_URL") ?? "https://api.paystack.co",
    webhookIps: (text("PAYSTACK_WEBHOOK_IPS") ?? "").split(",").map((ip) => ip.trim()).filter(Boolean),
  }),

  mail: () => ({
    smtpUrl: text("SMTP_URL"),
    from: text("MAIL_FROM") ?? "Gatepass <tickets@gatepass.test>",
  }),
};
