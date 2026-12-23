import "server-only";
import pg from "pg";
import { config } from "@/server/config";
import { identifier, type Sql } from "@/server/db/sql";

// Kobo amounts, counts and ids stay far below 2^53, so plain numbers are exact.
const INT8 = 20;
const types = {
  getTypeParser: ((oid: number, format?: "text" | "binary") =>
    oid === INT8 ? Number : pg.types.getTypeParser(oid, format as "text")) as typeof pg.types.getTypeParser,
};

/** Runs one statement. The pool and a transaction both implement it. */
export interface Db {
  /** All rows. */
  rows<R = Record<string, unknown>>(query: Sql): Promise<R[]>;
  /** The first row, or null. */
  row<R = Record<string, unknown>>(query: Sql): Promise<R | null>;
  /** Runs a write and returns how many rows it changed. */
  run(query: Sql): Promise<number>;
}

export interface Tx extends Db {
  /** Runs `fn` in a savepoint: if it throws, only its own work is undone. */
  savepoint<R>(fn: (tx: Tx) => Promise<R>): Promise<R>;
}

type Queryable = { query(q: pg.QueryConfig): Promise<pg.QueryResult> };

class Runner implements Tx {
  constructor(
    private readonly target: () => Queryable,
    private readonly depth = 0,
  ) {}

  private send(query: Sql) {
    // No statement name: Supabase's transaction pooler gives every transaction
    // a different server connection, where a named statement may not exist.
    return this.target().query({ ...query.toQuery(), types });
  }

  async rows<R>(query: Sql): Promise<R[]> {
    return (await this.send(query)).rows as R[];
  }

  async row<R>(query: Sql): Promise<R | null> {
    return ((await this.send(query)).rows[0] as R | undefined) ?? null;
  }

  async run(query: Sql): Promise<number> {
    return (await this.send(query)).rowCount ?? 0;
  }

  async savepoint<R>(fn: (tx: Tx) => Promise<R>): Promise<R> {
    const name = `sp_${this.depth + 1}`;
    const client = this.target();
    await client.query({ text: `SAVEPOINT ${name}` });
    try {
      const result = await fn(new Runner(this.target, this.depth + 1));
      await client.query({ text: `RELEASE SAVEPOINT ${name}` });
      return result;
    } catch (error) {
      await client.query({ text: `ROLLBACK TO SAVEPOINT ${name}` });
      throw error;
    }
  }
}

const holder = globalThis as unknown as { __gatepassPool?: pg.Pool };

function sslFor(url: string): pg.PoolConfig["ssl"] {
  const host = new URL(url).hostname;
  // Only a database on this machine, or one explicitly marked as reachable
  // over a private network, may skip TLS. Otherwise the certificate is checked.
  if (["localhost", "127.0.0.1", "[::1]"].includes(host) || process.env.DATABASE_TLS === "off") return false;
  const ca = config.databaseCa();
  return { rejectUnauthorized: true, ...(ca ? { ca } : {}) };
}

/** One pool per server instance, opened on first use and kept across dev reloads. */
export function pool(): pg.Pool {
  if (!holder.__gatepassPool) {
    const url = new URL(config.databaseUrl());
    // sslmode in the URL would override the checked TLS settings below.
    for (const key of ["sslmode", "sslrootcert", "sslcert", "sslkey", "uselibpqcompat"]) url.searchParams.delete(key);
    holder.__gatepassPool = new pg.Pool({
      connectionString: url.toString(),
      max: config.poolMax(),
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 10_000,
      ssl: sslFor(url.toString()),
      application_name: "gatepass",
    });
    // A dropped idle connection must not crash the server; the pool replaces it.
    holder.__gatepassPool.on("error", (error) => console.error("Idle database connection lost:", error.message));
  }
  return holder.__gatepassPool;
}

export const db: Db = new Runner(() => pool());

export async function closeDb(): Promise<void> {
  const open = holder.__gatepassPool;
  holder.__gatepassPool = undefined;
  await open?.end();
}

/**
 * One connection, BEGIN to COMMIT; any error rolls everything back. Inside
 * `fn` use only `tx`: asking the pool for a second connection while holding
 * one can deadlock when the pool is small.
 */
export async function transaction<R>(fn: (tx: Tx) => Promise<R>): Promise<R> {
  const client = await pool().connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN");
    const result = await fn(new Runner(() => client));
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch((e: Error) => { broken = e; });
    throw error;
  } finally {
    client.release(broken);
  }
}

export const tableNames = [
  "users", "auth_tokens", "email_verification_codes", "events", "ticket_types", "event_staff", "orders",
  "order_items", "payments", "refunds", "tickets", "webhook_events", "event_signing_keys", "staff_invitations",
  "scanner_devices", "scans", "jobs", "rate_limits", "task_runs",
] as const;
export type TableName = (typeof tableNames)[number];

/**
 * Schema-qualified table names: sql`SELECT 1 FROM ${T.orders}`. A pooled
 * connection keeps no search_path between transactions, so names are always
 * written in full.
 */
export const T = Object.defineProperties(
  {},
  Object.fromEntries(tableNames.map((name) => [name, { enumerable: true, get: () => identifier(config.schema(), name) }])),
) as Readonly<Record<TableName, Sql>>;

export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  const e = error as { code?: string; constraint?: string } | null;
  return e?.code === "23505" && (!constraint || e.constraint === constraint);
}
