import nextEnv from "@next/env";

// Migrations need a direct or session connection, not the transaction pooler.
nextEnv.loadEnvConfig(process.cwd());
if (process.env.DATABASE_MIGRATION_URL) process.env.DATABASE_URL = process.env.DATABASE_MIGRATION_URL;

const { migrate } = await import("@/server/db/migrate");
const { closeDb } = await import("@/server/db/client");
const applied = await migrate({ log: console.log });
console.log(applied.length ? `${applied.length} migration(s) applied.` : "Nothing to apply.");
await closeDb();
