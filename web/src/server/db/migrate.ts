import "server-only";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import { config } from "@/server/config";
import { pool } from "@/server/db/client";

/**
 * Applies web/migrations/*.sql in name order, each once and in its own
 * transaction. The files use plain table names; `SET LOCAL search_path` puts
 * them in the configured schema. It only ever moves forward: nothing here
 * drops or resets anything.
 */
export async function migrate(options: { pool?: pg.Pool; dir?: string; log?: (line: string) => void } = {}): Promise<string[]> {
  const dir = options.dir ?? path.join(process.cwd(), "migrations");
  const log = options.log ?? (() => {});
  const schema = config.schema();
  const files = (await readdir(dir)).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort();
  const applied: string[] = [];

  const client = await (options.pool ?? pool()).connect();
  try {
    for (const file of files) {
      const body = await readFile(path.join(dir, file), "utf8");
      await client.query("BEGIN");
      try {
        // One migrator at a time per schema; the lock ends with the transaction.
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`migrate:${schema}`]);
        await client.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
        await client.query(`SET LOCAL search_path TO "${schema}"`);
        await client.query(
          "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
        );
        const done = await client.query("SELECT 1 FROM schema_migrations WHERE name = $1", [file]);
        if (done.rowCount === 0) {
          await client.query(body);
          await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
          applied.push(file);
          log(`applied ${file}`);
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
  } finally {
    client.release();
  }
  return applied;
}
