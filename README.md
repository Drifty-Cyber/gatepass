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

## API so far (v1)

| Method | Path | Auth | Notes |
|---|---|---|---|
| POST | `/api/v1/auth/register` | none | 10 per hour per IP |
| POST | `/api/v1/auth/login` | none | 5/min per account+IP, 30/hour per account, 30/min per IP |
| POST | `/api/v1/auth/logout` | Bearer | revokes the current token |
| GET | `/api/v1/me` | Bearer | current user |

Tokens are Sanctum personal access tokens that expire after 7 days (`SANCTUM_TOKEN_EXPIRATION_MINUTES`).
