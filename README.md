# Gatepass

Event ticketing with Paystack checkout, signed QR tickets and offline-first gate check-in.

The full plan (features, data model, hard problems, milestones) is in [PLAN.md](PLAN.md). Architecture decisions go in [docs/adr](docs/adr).

## Layout

| Folder | What |
|---|---|
| `api/` | Laravel 13 API (PHP 8.4, PostgreSQL, Redis, Sanctum) |
| `web/` | Next.js 16 organiser and buyer app, scanner PWA |
| `docs/` | Architecture notes and ADRs |

## Run locally

Needs PHP 8.4, Composer, Node 24, PostgreSQL 17 and Redis. Docker Compose is planned.

```sh
# API
cd api
cp .env.example .env
composer install
php artisan key:generate
php artisan migrate
php artisan serve          # http://localhost:8000

# Web
cd web
cp .env.example .env.local
npm install
npm run dev                # http://localhost:3000
```

Tests use a separate `gatepass_test` database:

```sh
cd api && php artisan test
```

Web unit tests (offline decisions, IndexedDB store, and a ticket signed by the PHP API verifying in browser code):

```sh
cd web && npm test
```

The `Concurrency` suite starts real parallel PHP processes to prove checkout never oversells (see [ADR 0002](docs/adr/0002-inventory-reservations.md)). Run it alone with `php artisan test --testsuite=Concurrency`.

Background work runs on the queue and the scheduler (expired holds, payment reconciliation, refunds, emails). Locally, keep both running:

```sh
cd api && php artisan schedule:work
cd api && php artisan queue:work
cd api && php artisan reverb:start   # live dashboard websocket
```

The organiser dashboard is at `/dashboard` (sign up at `/register`). Security controls and open items are listed in [docs/SECURITY.md](docs/SECURITY.md).

### Paystack

Put a **test** secret key in `api/.env` (`PAYSTACK_SECRET_KEY=sk_test_...`). The API refuses live keys outside production. For webhooks on your machine, expose the API with a tunnel (for example `ngrok http 8000`) and set the webhook URL in the Paystack dashboard to `https://<tunnel>/api/v1/webhooks/paystack`. Without webhooks, payments still confirm when the buyer returns and through reconciliation. See [ADR 0003](docs/adr/0003-payment-confirmation.md) for how payments are confirmed exactly once.

## API so far (v1)

| Method | Path | Auth | Notes |
|---|---|---|---|
| POST | `/api/v1/auth/register` | none | 10 per hour per IP |
| POST | `/api/v1/auth/login` | none | 5/min per account+IP, 30/hour per account, 30/min per IP |
| POST | `/api/v1/auth/logout` | Bearer | revokes the current token |
| GET | `/api/v1/me` | Bearer | current user |
| GET | `/api/v1/events` | none | published upcoming events, 60/min per IP |
| GET | `/api/v1/events/{slug}` | none | published or cancelled event with ticket availability |
| GET, POST | `/api/v1/organiser/events` | Bearer | events you own or staff; create a draft |
| GET, PATCH, DELETE | `/api/v1/organiser/events/{id}` | Bearer | delete only drafts with no sales |
| POST | `/api/v1/organiser/events/{id}/publish` | Bearer | needs at least one ticket type |
| POST | `/api/v1/organiser/events/{id}/cancel` | Bearer | owner only |
| POST, PATCH, DELETE | `/api/v1/organiser/events/{id}/ticket-types[/{ticketTypeId}]` | Bearer | capacity never below sold + reserved |
| GET, DELETE | `/api/v1/organiser/events/{id}/staff[/{userId}]` | Bearer | list (owner, manager); remove (owner) |
| POST | `/api/v1/events/{slug}/orders` | none | needs `Idempotency-Key`; holds tickets for 15 min; 10/min per IP, 5/min per email |
| GET | `/api/v1/orders/{id}` | `X-Order-Token` | buyer views their order; wrong token is a 404 |
| POST | `/api/v1/orders/{id}/cancel` | `X-Order-Token` | releases the hold |
| POST | `/api/v1/orders/{id}/pay` | `X-Order-Token` | returns the Paystack checkout URL (or confirms a free order) |
| POST | `/api/v1/orders/{id}/verify` | `X-Order-Token` | asks Paystack and issues tickets if paid |
| POST | `/api/v1/webhooks/paystack` | HMAC signature | `charge.success`, `refund.processed`, `refund.failed` |
| GET, POST | `/api/v1/organiser/events/{id}/invitations` | Bearer (full) | list (owner, manager); invite by email (owner, 30/hour) |
| DELETE | `/api/v1/organiser/events/{id}/invitations/{invitationId}` | Bearer (full) | revoke (owner) |
| POST | `/api/v1/invitations/accept` | Bearer (full) | only for the invited email; single use |
| POST | `/api/v1/scanner/events/{id}/devices` | Bearer (full) | staff get a scan-only device token for one event |
| GET | `/api/v1/scanner/me` | device token | device, event and live admitted count |
| POST | `/api/v1/scanner/scan` | device token | `admitted`, `already_used`, `invalid`, `wrong_event`, `void`, `event_cancelled` |
| GET | `/api/v1/scanner/manifest[?since=]` | device token | ticket list for offline use (full, or changes since a cursor) |
| POST | `/api/v1/scanner/sync` | device token | uploads up to 200 offline scans; idempotent; reports `conflict` for double entry |
| GET | `/api/v1/organiser/events/{id}/scan-conflicts` | Bearer (full) | tickets admitted twice (owner, manager) |
| POST | `/api/v1/auth/email/send-code`, `/api/v1/auth/email/verify` | Bearer | 6-digit email code; required before organiser actions |
| GET | `/api/v1/organiser/events/{id}/stats` | Bearer (full) | sales, revenue, admissions per minute (owner, manager) |
| GET | `/api/v1/organiser/events/{id}/orders` | Bearer (full) | paginated, searchable (owner, manager) |
| POST | `/api/v1/scanner/sign-out` | device token | revokes this device |

Tokens are Sanctum personal access tokens that expire after 7 days (`SANCTUM_TOKEN_EXPIRATION_MINUTES`).

### Roles

| Action | Owner | Manager | Scanner | Anyone else |
|---|---|---|---|---|
| View event in organiser API | yes | yes | yes | 404 |
| Edit event and ticket types, publish | yes | yes | no | 404 |
| Cancel, delete, remove staff | yes | no | no | 404 |

### Local demo data

`php artisan migrate:fresh --seed` creates a published demo event at `/e/lagos-tech-fest-demo` and prints a one-off random password for `organiser@gatepass.test`.

## Known risks and open items

- The web server forwards each buyer's IP in `X-Forwarded-For`, and the API trusts that header only from hosts in `TRUSTED_PROXIES` (defaults to localhost). Set it to the web server's address in production.
- Bots can hold stock without paying, within the rate limits and two open holds per email. Add a CAPTCHA or queue if this is abused.
- There is no organiser UI for sending invitations yet (M6); use the API. Staff sign in at `/login` and scan at `/scan`.
- The scanner needs camera permission and HTTPS on real phones (browsers only allow the camera on secure origins). A paste box covers devices without a camera.
- Registration reveals whether an email already has an account (the "email taken" error). Acceptable for organiser sign-up; revisit if buyer accounts are added.
