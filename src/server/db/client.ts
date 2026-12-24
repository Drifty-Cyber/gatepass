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
    // No statement name: a transaction pooler gives every transaction a
    // different server connection, where a named statement may not exist.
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
      // Far below the five quiet minutes after which a free database sleeps.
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

const RETRY_AFTER_MS = [250, 1000];
/** No new try after this long; a person is waiting. */
const GIVE_UP_MS = 12_000;
/** Past this, a frozen function or a sleeping database may have cut the connection. */
const TRUST_IDLE_MS = 3000;
const PING_TIMEOUT_MS = 3000;
/** Times are from performance.now(): Next refuses Date.now() here while it prerenders a page that reads the database. */
const lastUsed = new WeakMap<pg.PoolClient, number>();

/** Refusals that another try cannot change: wrong login or database, quota used up, bad certificate. */
const permanent = (error: unknown): boolean => /^(28|3D|42|53000|CERT_|ERR_TLS|UNABLE_|SELF_SIGNED|DEPTH_ZERO)/.test(String((error as { code?: unknown } | null)?.code ?? ""));

async function answers(client: pg.PoolClient): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), PING_TIMEOUT_MS); });
  const ping = client.query("SELECT 1").then(() => true, () => false);
  try {
    return await Promise.race([ping, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A connection that works. A database asleep after a quiet spell can be slow
 * or refuse at first, and a pooled connection can be dead after one. Retrying
 * here is safe because no statement of the caller has been sent yet; once one
 * has, nothing is ever repeated.
 */
async function acquire(): Promise<pg.PoolClient> {
  const started = performance.now();
  for (let failures = 0; ; ) {
    let client: pg.PoolClient;
    try {
      client = await pool().connect();
    } catch (error) {
      if (failures >= RETRY_AFTER_MS.length || performance.now() - started > GIVE_UP_MS || permanent(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER_MS[failures++]));
      continue;
    }
    const used = lastUsed.get(client);
    if (used === undefined || performance.now() - used < TRUST_IDLE_MS || (await answers(client))) return client;
    // Dropped, not counted as a failure: the pool holds only a few of these.
    client.release(true);
  }
}

function release(client: pg.PoolClient, broken?: Error): void {
  lastUsed.set(client, performance.now());
  client.release(broken);
}

export const db: Db = new Runner(() => ({
  async query(q) {
    const client = await acquire();
    try {
      const result = await client.query(q);
      release(client);
      return result;
    } catch (error) {
      // A refusal from Postgres leaves the connection usable; anything else may not.
      release(client, error instanceof pg.DatabaseError ? undefined : (error as Error));
      throw error;
    }
  },
}));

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
  const client = await acquire();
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
    release(client, broken);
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
