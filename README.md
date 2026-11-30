# Gatepass

Event ticketing for Nigerian events: organisers sell through Paystack, buyers get signed QR tickets, and gate staff scan on their phones, online or with no signal at all. Every ticket admits exactly one person, once.

It is a small product with four hard problems in it, each solved deliberately and proven with tests:

| Problem | How Gatepass handles it | Proof |
|---|---|---|
| **Overselling** when hundreds of buyers hit "buy" at once | One conditional `UPDATE` per ticket type, all-or-nothing orders, a database `CHECK` as backstop, 15-minute holds | 60 parallel processes for 20 seats never oversell; k6 script for 500 buyers vs 100 seats ([ADR 0002](docs/adr/0002-inventory-reservations.md)) |
| **Money taken but no ticket** | Return page, signed webhook and a reconciliation job all feed one locked confirm step; Paystack verify is the only truth; late payments are re-checked or refunded | 15 processes confirming one payment issue tickets once ([ADR 0003](docs/adr/0003-payment-confirmation.md)) |
| **Fake or duplicate tickets** | Ed25519-signed QR codes per event; admit is a single compare-and-set | 16 scans of one ticket from 4 gates admit once; a PHP-signed ticket verifies in browser code ([ADR 0004](docs/adr/0004-ticket-signing-and-scanning.md)) |
| **Scanning with no signal** | Phones keep a delta-synced ticket list and the event public key, admit offline, upload idempotently; double entry is reported, not hidden | 8 offline phones syncing one ticket: 1 admit, 7 conflicts ([ADR 0005](docs/adr/0005-offline-scanning.md)) |

## Architecture

```mermaid
flowchart LR
  buyer([Buyer]) --> web
  organiser([Organiser]) --> web
  phone([Gate phone<br/>scanner PWA]) --> web
  paystack([Paystack]) -- signed webhooks --> api

  subgraph server [One server, Docker Compose]
    caddy[Caddy<br/>HTTPS] --> web[Next.js 16<br/>pages + same-origin proxies]
    caddy --> api
    caddy --> reverb[Reverb<br/>websocket]
    web -- bearer token from<br/>httpOnly cookie --> api[Laravel 13 API<br/>FrankenPHP]
    api --> pg[(PostgreSQL 17)]
    api --> redis[(Redis)]
    queue[Queue worker<br/>emails, refunds, broadcasts] --> redis
    queue --> reverb
    scheduler[Scheduler<br/>hold expiry, reconciliation] --> pg
  end

  api -- verify, refund --> paystack
  reverb -- live counts --> organiser
```

- **API tokens never reach browser JavaScript.** The Next.js server keeps them in httpOnly cookies and calls the API itself ([ADR 0001](docs/adr/0001-api-token-auth.md)).
- **The API is private.** Only Paystack webhooks and the health check are exposed through Caddy.
- **Scanner phones** get a scan-only token per event, kept in a `SameSite=Strict` cookie, and work offline from IndexedDB.

## Features

- Organisers: sign up with email code, create events and ticket types, publish, cancel, invite gate staff by email, see sales, revenue, orders and a live check-in counter.
- Buyers: guest checkout, 15-minute holds, Paystack payment, QR tickets on the order page and by email, automatic refunds when a late payment cannot be honoured.
- Gate staff: phone scanner with camera or paste box, instant green/red result, online first with offline fallback, double-entry warnings.

Security controls, with the test that proves each one, are in [docs/SECURITY.md](docs/SECURITY.md).

## Stack

Laravel 13 (PHP 8.4), PostgreSQL 17, Redis, Laravel Reverb, Sanctum · Next.js 16 (React 19, TypeScript, Tailwind) · Pest, Vitest, k6 · Docker Compose, Caddy, FrankenPHP · GitHub Actions.

## Repository

| Path | What |
|---|---|
| `api/` | Laravel API, jobs, scheduler, tests (`tests/Concurrency` runs real parallel processes) |
| `web/` | Next.js app: public pages, checkout, dashboard, scanner PWA |
| `infra/` | Docker Compose stack, Caddyfile, k6 load test, `render/` single-container image for the free demo |
| `docs/` | ADRs, [API reference](docs/API.md), [security](docs/SECURITY.md), [deploy guide](docs/DEPLOY.md), [demo script](docs/DEMO.md) |
| `PLAN.md` | Original plan and milestones |

## Run it

### With Docker (recommended)

```sh
cp infra/.env.example infra/.env   # fill in secrets; see docs/DEPLOY.md
docker compose -f infra/docker-compose.yml --env-file infra/.env up -d --build
```

### Free demo (Render + Vercel)

The API runs as one free Render service and the web app on Vercel; see [docs/deploy-render-vercel.md](docs/deploy-render-vercel.md). The free API sleeps when idle, so **the first page load after a quiet spell can take about a minute** while it wakes up. On the demo, emails go to the server log and checkout stays unavailable until Paystack test keys are added.

### Without Docker

Needs PHP 8.4 (pdo_pgsql, redis, sodium), Composer, Node 24, PostgreSQL 17 and Redis.

```sh
cd api && cp .env.example .env && composer install && php artisan key:generate
php artisan migrate --seed      # demo event at /e/lagos-tech-fest-demo
php artisan serve               # :8000
php artisan queue:work          # emails, refunds, live updates
php artisan schedule:work       # hold expiry, payment reconciliation
php artisan reverb:start        # live dashboard websocket

cd web && cp .env.example .env.local && npm install && npm run dev   # :3000
```

For payments, put a Paystack **test** key in `api/.env` (`PAYSTACK_SECRET_KEY=sk_test_...`); the API refuses live keys outside production.

## Tests

```sh
cd api && php artisan test                          # 130+ tests, needs Postgres (gatepass_test)
cd api && php artisan test --testsuite=Concurrency  # the parallel-process races only
cd web && npm test                                  # offline logic, IndexedDB store, signatures
```

CI runs both suites, dependency audits, lint, the production web build and both Docker image builds on every push.

## Status

Milestones M0 to M7 are complete in code. Still to do by hand: deploy to the server, run the k6 test there and record the numbers, test camera and offline scanning on a real phone over HTTPS, and record the demo video. Known open items are listed at the end of [docs/SECURITY.md](docs/SECURITY.md).
