# ADR 0004: Ed25519-signed QR codes, one atomic admit, per-event device tokens

Status: accepted (M4). The class and endpoint names are from the first, Laravel version; the decision still holds in the Next.js app ([ADR 0006](0006-nextjs-backend-on-postgres.md))

## Context

At the gate, three things go wrong: forged tickets (someone edits a QR code or makes one up), duplicates (a screenshot shared with friends, or two gates scanning the same ticket at once), and over-powered credentials (a lost scanner phone that can also edit the event or see sales).

## Decision

1. **QR codes carry a signed payload,** not just an id: `GP1.<ticket id>.<event id>.<key id>.<Ed25519 signature>`. Each event has its own key pair. The private key is encrypted with `APP_KEY` and never leaves the API; the public key is given to registered scanners so they can reject forgeries with no network (needed for M5). No personal data is in the code.
2. **Signatures prove a ticket is genuine, not unused.** "Admit once" is a single compare-and-set: `UPDATE tickets SET status = 'used' WHERE id = ? AND status = 'valid'`. A test races 16 processes from 4 devices on one ticket and admits it once; the rest see "Already used at 19:42 by Gate A".
3. **Scanner phones get their own token,** created from a staff login: it can only call the scan endpoints for one event (`scan:<event>` ability) and expires 12 hours after the event ends. Organiser endpoints require full-access tokens, so a lost phone cannot change the event. The staff member's role is re-checked on every scan, and removing them from the staff list revokes their devices immediately.
4. **Tokens never reach browser JavaScript.** The web app keeps the staff session and the device token in httpOnly cookies (the device cookie is `SameSite=Strict` and scoped to that event's scanner pages) and proxies scans through a same-origin route that also checks the `Origin` header.
5. **Staff join by invitation:** a random token (only its hash is stored), emailed in the URL fragment, single use, seven-day expiry, and only accepted by an account with the invited email address.

## Consequences

- A screenshot of a valid ticket works once, for whoever reaches the gate first. That is inherent to bearer tickets; showing the buyer's name on the scanner lets staff challenge obvious misuse.
- Revoking a person is instant online. Offline scanning (M5) has to accept that a phone without signal cannot learn about revocations until it reconnects.
- Rotating an event key would invalidate every issued QR code; a key id is in the payload so rotation can be added without changing the format.
