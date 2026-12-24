# ADR 0006: The backend moves into the Next.js app

Status: accepted. Supersedes the transport parts of ADR 0001 and ADR 0004; the guarantees in ADRs 0002 to 0005 are unchanged. The hosting in points 3, 8 and 9 (Supabase, a cron every minute, Realtime) was replaced by [ADR 0007](0007-neon-and-github-schedule.md) and is now an optional alternative.

## Context

Gatepass ran as a Laravel API plus Redis, a queue worker, a scheduler and a websocket server, with Next.js in front. That is five processes to host for a small app. The goal is one Next.js deployable on Vercel's free plan with Postgres on Supabase, without weakening any promise: never oversell, never issue twice for one payment, never lose a paid order.

Serverless changes three assumptions. Instances share no memory, a function can stop at any moment after it answers, and nothing runs unless something calls it.

## Decision

1. **In-process services, no JSON API.** The web app was the API's only client. Server Actions and route handlers now call typed functions in `web/src/server` directly. Every function takes the caller's token and does its own rate limiting, authentication, role check and validation, and refuses with the same status and error codes the API used. Only what outsiders must call is HTTP: the Paystack webhook, the cron endpoint and the scanner's same-origin routes.
2. **Data access: `pg` with a small tagged-template helper.** The locking SQL is the product here, so it stays visible and reviewable. `` sql`...` `` binds every value as a parameter; only other `sql` fragments are spliced in. An ORM was rejected for hiding lock order. `postgres.js` was tried and rejected: it pipelines queries by default, which Supabase documents as unsafe through its transaction pooler.
3. **Transaction pooling.** Runtime traffic uses Supabase's transaction pooler (port 6543). A server connection is only ours between `BEGIN` and `COMMIT`, so the code uses no named prepared statements, no `SET`, no `LISTEN` and no session advisory locks. Table names are always schema-qualified instead of relying on `search_path`. `SELECT ... FOR UPDATE`, conditional `UPDATE`s, savepoints and `pg_advisory_xact_lock` live inside one transaction, and therefore on one connection.
4. **Migrations: ordered SQL files**, applied once each by `npm run db:migrate` under an advisory lock, over the direct or session connection. They only move forward.
5. **One configurable schema** (`DATABASE_SCHEMA`, default `gatepass`), never `public`, because a Supabase project may host other apps. It is not exposed through the Data API, `anon` and `authenticated` are revoked, and row level security is on with no policies.
6. **Sessions: our own tokens in Postgres**, stored as SHA-256 hashes, in the same httpOnly cookies as before. Supabase Auth was rejected: it would move accounts out of our schema, and scanner devices need our own scoped tokens anyway. Passwords use scrypt from Node's crypto, which needs no native package.
7. **A jobs table replaces the queue.** A job is inserted in the same transaction as the change that needs it, so a paid order and its email commit together or not at all. Runners claim jobs with `FOR UPDATE SKIP LOCKED` and a lease; a crashed runner's job is picked up when the lease ends. Handlers are safe to repeat. `after()` gives each job a head start, and cron guarantees it.
8. **Scheduling: Supabase Cron calls `/api/cron/tick` every minute** with a bearer secret. Vercel's free plan only allows daily cron, which is kept as a backstop. Each step claims its work in the database, so overlapping or repeated calls are harmless.
9. **Live counter: Supabase Realtime** on one private channel per event, counts only. The browser gets a 10 minute token that opens only that channel, and only after a role check. Polling every 20 seconds is the fallback, and is all that runs locally.
10. **Rate limits are rows in Postgres**, because a counter in one instance's memory protects nothing. Keys are HMACs, so no emails or addresses are stored.

## Consequences

- One thing to deploy and no Redis, worker or websocket server to run.
- Every guarantee is enforced by Postgres, so it holds however many instances run. The race tests use separate processes and connections to prove it.
- Rate limiting costs one small write per limit on each limited request.
- If cron stops, unpaid holds linger and retries wait. Checkout frees lapsed holds itself when an event looks sold out, and the daily Vercel call catches the rest.

## Risks

| Risk | Handling |
|---|---|
| Supabase pauses a free project after 7 quiet days | The per-minute job counts as activity only while the project runs; documented in the deploy guide |
| `pg_net` briefly keeps the cron secret in a request table that database logins can read | The secret only triggers idempotent work; it grants no data |
| A removed manager keeps an open live channel until their token ends | At most 10 minutes, and it carries only counts |
| Transaction pooler behaviour cannot be tested without Supabase | Nothing session-level is used; verify with the checklist in the deploy guide |
