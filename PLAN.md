# Gatepass: plan

A small event ticketing platform. Organisers create events with ticket types and limits and sell through Paystack. Buyers get signed QR tickets by email. Gate staff scan tickets on a phone, online or offline, and every ticket admits exactly once.

The portfolio goal is to show senior-level handling of concurrency, payments reliability, cryptographic ticket integrity and offline-first sync, with proof (tests, load tests, written trade-offs) in the repo.

## Stack

| Layer | Choice |
|---|---|
| API | Laravel 13, PHP 8.4, PostgreSQL |
| Queues and cache | Redis, Laravel Horizon |
| Web (organiser and buyer) | Next.js 16, TypeScript |
| Scanner | PWA (service worker, IndexedDB) |
| Real-time | Laravel Reverb (live check-in counter) |
| Infra | Docker Compose locally, GitHub Actions CI, AWS later |
| Testing | Pest (API), Vitest/Playwright (web), k6 (load) |

Repo layout (monorepo):

```
Gatepass/
  api/        Laravel API
  web/        Next.js organiser + buyer app, scanner PWA route
  infra/      docker compose, k6 scripts, deploy config
  docs/       architecture, ADRs, load-test results
```

## MVP features

- Organiser sign-up and login; create events and ticket types (price, capacity, sales window, per-order limit); invite gate staff.
- Public event page; checkout through Paystack (test mode).
- QR tickets emailed to the buyer; magic link to view tickets again.
- Scanner PWA for staff: admit once, online and offline.
- Organiser dashboard: sales, revenue, live check-in count.

Later: promo codes, refunds UI, ticket transfer, Paystack split payments, waitlist, wallet passes.

## Data model (core)

- `users`
- `events`: organiser_id, slug, title, venue, starts_at, ends_at, timezone, currency, status (draft, published, cancelled)
- `event_staff`: event_id, user_id, role
- `ticket_types`: event_id, name, price_kobo, capacity, reserved, sold, sales_starts_at, sales_ends_at, per_order_limit
- `orders`: uuid, event_id, buyer_email, buyer_name, status (pending, paid, expired, failed, refunded), total_kobo, currency, paystack_reference (unique), idempotency_key (unique), expires_at, paid_at
- `order_items`: order_id, ticket_type_id, qty, unit_price_kobo
- `tickets`: uuid, order_id, ticket_type_id, event_id, status (valid, used, void), used_at, used_by_device_id
- `event_signing_keys`: event_id, public_key, encrypted private_key, rotated_at
- `webhook_events`: provider, provider_event_id (unique), payload, signature_valid, processed_at
- `scanner_devices`: event_id, staff_id, token_hash, revoked_at, last_sync_at
- `scan_logs`: ticket_id, device_id, scanned_at (device clock), received_at, result (admitted, duplicate, invalid, conflict)

## Hard problems

### 1. Overselling under concurrent purchases

Checkout reserves stock with one atomic conditional update inside a transaction:

```sql
UPDATE ticket_types
SET reserved = reserved + :qty
WHERE id = :id AND sold + reserved + :qty <= capacity
```

Zero rows updated means sold out. Reservations expire after 15 minutes and an expiry job releases them. On payment, reserved moves to sold in the same transaction that issues the tickets. Proof: a k6 test with 500 concurrent buyers for 100 tickets sells exactly 100.

### 2. Money taken but no ticket issued

Two independent paths lead to issuance: the Paystack webhook (HMAC-SHA512 signature verified) and a server-side verify call when the buyer returns. Both are idempotent through the unique reference and an order state machine, and both check amount and currency against the order. A reconciliation job polls Paystack for orders stuck in pending. A payment that lands after the reservation expired is issued if capacity remains, otherwise refunded automatically. Emails go through the queue after commit, so a mail failure never loses a ticket.

### 3. Fake or duplicate tickets

The QR payload is `ticket_id + event_id` signed with an Ed25519 key per event. The scanner holds only the public key, so it can verify authenticity offline. No personal data in the QR. Signatures stop forgery; only ticket state stops reuse, so the scanner shows "already used at 19:42, Gate B".

### 4. Offline scanning

Before doors open, each device downloads the event's ticket manifest into IndexedDB. Scans are validated locally, queued, and synced in batches when the network returns. Two offline devices can admit the same ticket; no offline design prevents this fully. The server detects it on sync, records a conflict and reports it. Mitigations: frequent sync while online, gates restricted to ticket types. The trade-off is written up as an ADR.

## Security baseline

- Rate limits per IP and per email or device on checkout, magic links and scanner login.
- Magic-link tokens from a CSPRNG, hashed at rest, short expiry, single use.
- Scanner device tokens scoped to one event, revocable, stored hashed.
- Ownership/role checks on every organiser and staff endpoint (policies).
- Webhook signature verification; webhook events stored and deduplicated.
- Secrets only in env; no secrets committed.
- Tests prove each protection.

## Milestones

- [x] M0: repo skeleton, CI, auth (Docker Compose deferred; roles land with events in M1)
- [x] M1: events, ticket types, roles and policies, public event page
- [x] M2: reservations and checkout, multi-process concurrency tests (k6 run against a multi-worker server moves to M7 with Docker)
- [x] M3: Paystack checkout, webhooks, verify call, reconciliation, refunds, ticket issuance and email
- [x] M4: signed QR codes, staff invitations, scanner devices, online scanning
- [x] M5: offline scanner PWA, sync, conflict reporting
- [x] M6: organiser dashboard with live Reverb counter, email verification, security hardening
- [x] M7: Docker stack, deploy guide, k6 load test, CI image builds, README with architecture diagram, demo script (still manual: deploy, run k6 on the server, record the video)

## Migration: Laravel API into Next.js

One Next.js deployable with Postgres on Neon (ADRs 0006 and 0007). `api/` stays in place and working until the new backend has been reviewed.

- [x] 0. ADR, foundation, schema, test harness on real Postgres
- [x] 1. Accounts, email codes, sessions, events, ticket types, staff and invitations
- [x] 2. Guest checkout, holds, expiry, race tests with separate processes
- [x] 3. Paystack: initialise, webhook, verify, reconciliation, refunds, reliable jobs
- [x] 4. Signed tickets, scanner online and offline, dashboard, live counter
- [x] 5. CI, Docker, README, deploy guide, independent review
