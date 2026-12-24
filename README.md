# Gatepass

Event ticketing for Nigerian events: organisers sell through Paystack, buyers get signed QR tickets, and gate staff scan on their phones, online or with no signal at all. Every ticket admits exactly one person, once.

It is a small product with four hard problems in it, each solved deliberately and proven with tests:

| Problem | How Gatepass handles it | Proof |
|---|---|---|
| **Overselling** when hundreds of buyers hit "buy" at once | One conditional `UPDATE` per ticket type, all-or-nothing orders, a database `CHECK` as backstop, 15-minute holds | 60 buyers racing from separate processes for 20 seats never oversell ([ADR 0002](docs/adr/0002-inventory-reservations.md)) |
| **Money taken but no ticket** | Return page, signed webhook and a reconciliation job all feed one locked confirm step; Paystack verify is the only truth; late payments are re-checked or refunded | 15 processes confirming one payment issue tickets once ([ADR 0003](docs/adr/0003-payment-confirmation.md)) |
| **Fake or duplicate tickets** | Ed25519-signed QR codes per event; admit is a single compare-and-set | 16 scans of one ticket from 4 gates admit once; server-signed tickets verify in browser code ([ADR 0004](docs/adr/0004-ticket-signing-and-scanning.md)) |
| **Scanning with no signal** | Phones keep a delta-synced ticket list and the event public key, admit offline, upload idempotently; double entry is reported, not hidden | 8 offline phones syncing one ticket: 1 admit, 7 conflicts ([ADR 0005](docs/adr/0005-offline-scanning.md)) |

## Architecture

One Next.js app holds the pages and the backend. Postgres does the hard parts, so every guarantee holds however many server instances run ([ADR 0006](docs/adr/0006-nextjs-backend-on-postgres.md)).

```mermaid
flowchart LR
  buyer([Buyer]) --> app
  organiser([Organiser]) --> app
  phone([Gate phone<br/>scanner PWA]) --> app
  paystack([Paystack]) -- signed webhooks --> app
  cron([GitHub Actions<br/>every 15 minutes]) -- bearer secret --> app

  app[Next.js 16 on Vercel<br/>pages, server actions,<br/>webhook, cron] --> pg[(Postgres on Neon<br/>orders, tickets, jobs,<br/>sessions, rate limits)]
  app -- verify, refund --> paystack
```

- **Tokens never reach browser JavaScript.** Sessions, orders and scanner devices each use their own httpOnly cookie.
- **Reliable work without a queue server.** Emails, webhooks and refunds are rows in a jobs table, written in the same transaction as the change that needs them.
- **Nothing a buyer waits for needs the schedule.** Lapsed holds go back on sale by their end time, and emails and refunds start right after the request. The 15 minute tick is a safety net, so the free database can sleep in between ([ADR 0007](docs/adr/0007-neon-and-github-schedule.md)).
- **The database is closed to browsers.** The app uses no data API, tables live in their own schema where browser roles have no grants, and row level security is on.
- **Scanner phones** get a scan-only token per event and work offline from IndexedDB.

There is no public JSON API. Outsiders can call only `POST /api/webhooks/paystack` (HMAC signature) and `/api/cron/tick` (bearer secret).

## Features

- Organisers: sign up with email code, create events and ticket types, publish, cancel, invite gate staff by email, see sales, revenue, orders and a live check-in counter.
- Buyers: guest checkout, 15-minute holds, Paystack payment, QR tickets on the order page and by email, automatic refunds when a late payment cannot be honoured.
- Gate staff: phone scanner with camera or paste box, instant green/red result, online first with offline fallback, double-entry warnings.

Security controls, with the test that proves each one, are in [docs/SECURITY.md](docs/SECURITY.md).

## Stack

Next.js 16 (React 19, TypeScript, Tailwind), PostgreSQL 17, `pg`, Zod · Vitest on real Postgres · Vercel and Neon, or Docker Compose with Caddy · GitHub Actions for CI and the schedule.

## Repository

| Path | What |
|---|---|
| `web/src/app` | Pages, server actions, webhook, cron and scanner routes |
| `web/src/server` | The backend: accounts, events, checkout, payments, scanning, jobs |
| `web/migrations` | Database schema |
| `.github/workflows` | CI, and the scheduled call to the app |
| `web/supabase` | Optional: cron and Realtime setup if you use Supabase instead of Neon |
| `web/tests` | Backend tests on real Postgres, including races between separate processes |
| `infra/` | Docker Compose stack for one server |
| `docs/` | ADRs, [security](docs/SECURITY.md), deploy guides, [demo script](docs/DEMO.md) |

## Run it

Needs Node 24 and PostgreSQL 17.

```sh
createdb gatepass_next
cd web && npm install
cp .env.example .env.local     # then add APP_KEY and CRON_SECRET from: npm run keys
npm run db:migrate
npm run db:seed                # demo event at /e/lagos-tech-fest-demo
npm run dev -- --port 3104
```

Without SMTP settings, emails are written to `web/.mail`. For payments, add a Paystack **test** key; live keys are refused outside production. Locally nothing calls the cron endpoint, so run it by hand to see the scheduled work:

```sh
curl -H "Authorization: Bearer $CRON_SECRET" http://localhost:3104/api/cron/tick
```

To deploy, see [Vercel, Neon and GitHub Actions](docs/deploy-vercel-neon.md) or [one server with Docker](docs/DEPLOY.md).

## Tests

```sh
createdb gatepass_next_test
cd web && npm test             # everything; the backend tests need Postgres
cd web && npm run test:unit    # offline scanning, IndexedDB and signature checks only
```

CI runs the tests, a dependency audit, lint, type checks, the production build and the Docker image build.

## Status

The first version had a Laravel API; the last commit that contains it is `6305921`.

Complete in code, not deployed yet. Still to do by hand: create the Neon and Vercel projects, add the schedule's two GitHub settings, work through the [deploy checklist](docs/deploy-vercel-neon.md#7-check-before-sharing-the-link), and test camera and offline scanning on a real phone. Known open items are at the end of [docs/SECURITY.md](docs/SECURITY.md).
