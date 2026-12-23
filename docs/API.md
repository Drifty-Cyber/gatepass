> This describes the original Laravel API in `api/`. The Next.js app has no public JSON API: it calls `web/src/server` directly, with the same rules and error codes ([ADR 0006](adr/0006-nextjs-backend-on-postgres.md)). Its only endpoints for outsiders are `POST /api/webhooks/paystack` (HMAC signature) and `/api/cron/tick` (bearer secret).

# Gatepass API (v1)

All routes are under `/api/v1`. JSON in, JSON out. Errors carry a stable `code` where the client needs to react (for example `sold_out`, `email_unverified`).

| Method | Path | Auth | Notes |
|---|---|---|---|
| POST | `/auth/register` | none | 10 per hour per IP |
| POST | `/auth/login` | none | 5/min per account+IP, 30/hour per account, 30/min per IP |
| POST | `/auth/logout` | Bearer | revokes the current token |
| GET | `/me` | Bearer | current user |
| GET | `/events` | none | published upcoming events, 60/min per IP |
| GET | `/events/{slug}` | none | published or cancelled event with ticket availability |
| GET, POST | `/organiser/events` | Bearer | events you own or staff; create a draft |
| GET, PATCH, DELETE | `/organiser/events/{id}` | Bearer | delete only drafts with no sales |
| POST | `/organiser/events/{id}/publish` | Bearer | needs at least one ticket type |
| POST | `/organiser/events/{id}/cancel` | Bearer | owner only |
| POST, PATCH, DELETE | `/organiser/events/{id}/ticket-types[/{ticketTypeId}]` | Bearer | capacity never below sold + reserved |
| GET, DELETE | `/organiser/events/{id}/staff[/{userId}]` | Bearer | list (owner, manager); remove (owner) |
| POST | `/events/{slug}/orders` | none | needs `Idempotency-Key`; holds tickets for 15 min; 10/min per IP, 5/min per email |
| GET | `/orders/{id}` | `X-Order-Token` | buyer views their order; wrong token is a 404 |
| POST | `/orders/{id}/cancel` | `X-Order-Token` | releases the hold |
| POST | `/orders/{id}/pay` | `X-Order-Token` | returns the Paystack checkout URL (or confirms a free order) |
| POST | `/orders/{id}/verify` | `X-Order-Token` | asks Paystack and issues tickets if paid |
| POST | `/webhooks/paystack` | HMAC signature | `charge.success`, `refund.processed`, `refund.failed` |
| GET, POST | `/organiser/events/{id}/invitations` | Bearer (full) | list (owner, manager); invite by email (owner, 30/hour) |
| DELETE | `/organiser/events/{id}/invitations/{invitationId}` | Bearer (full) | revoke (owner) |
| POST | `/invitations/accept` | Bearer (full) | only for the invited email; single use |
| POST | `/scanner/events/{id}/devices` | Bearer (full) | staff get a scan-only device token for one event |
| GET | `/scanner/me` | device token | device, event and live admitted count |
| POST | `/scanner/scan` | device token | `admitted`, `already_used`, `invalid`, `wrong_event`, `void`, `event_cancelled` |
| GET | `/scanner/manifest[?since=]` | device token | ticket list for offline use (full, or changes since a cursor) |
| POST | `/scanner/sync` | device token | uploads up to 200 offline scans; idempotent; reports `conflict` for double entry |
| GET | `/organiser/events/{id}/scan-conflicts` | Bearer (full) | tickets admitted twice (owner, manager) |
| POST | `/auth/email/send-code`, `/auth/email/verify` | Bearer | 6-digit email code; required before organiser actions |
| GET | `/organiser/events/{id}/stats` | Bearer (full) | sales, revenue, admissions per minute (owner, manager) |
| GET | `/organiser/events/{id}/orders` | Bearer (full) | paginated, searchable (owner, manager) |
| POST | `/scanner/sign-out` | device token | revokes this device |

Tokens are Sanctum personal access tokens that expire after 7 days (`SANCTUM_TOKEN_EXPIRATION_MINUTES`).

### Roles

| Action | Owner | Manager | Scanner | Anyone else |
|---|---|---|---|---|
| View event in organiser API | yes | yes | yes | 404 |
| Edit event and ticket types, publish | yes | yes | no | 404 |
| Cancel, delete, remove staff | yes | no | no | 404 |

### Local demo data

`php artisan migrate:fresh --seed` creates a published demo event at `/e/lagos-tech-fest-demo` and prints a one-off random password for `organiser@gatepass.test`.
