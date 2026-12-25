# ADR 0005: Offline scanning detects double entry; it cannot prevent it

Status: accepted (M5). The class and endpoint names are from the first, Laravel version; the decision still holds in the Next.js app ([ADR 0006](0006-nextjs-backend-on-postgres.md))

## Context

Venues lose signal: basements, packed stadiums, a router that dies at doors-open. If the scanner needs the server for every scan, the gate stops. If phones decide alone, two phones can each admit the same ticket, because neither knows what the other did. This is the CAP trade-off in a car park: with the network partitioned, the gate can stay available or stay consistent, not both.

## Decision

Stay available, and detect conflicts afterwards.

1. **Online first.** Every scan goes to the server, which is the authority (ADR 0004). The phone falls back to deciding locally only when the server cannot be reached within 2.5 seconds or returns a server error. After a failure, scans skip the network for 15 seconds so the gate stays fast; background sync brings the phone back online when the server answers.
2. **The phone keeps a copy of the event:** the ticket list (id, type, status, short holder name like "Chidi G.") and the event's public signing key, refreshed every 30 seconds with only the changes since the last download. It holds no tokens; uploads go through the web server, which keeps the device token in an httpOnly cookie.
3. **Offline decisions:**
   - Bad signature or another event's ticket: rejected on the phone, no network needed.
   - Ticket this phone has seen used: "Already used".
   - Valid ticket: admitted, marked used locally, and queued.
   - Genuine (signed) ticket missing from the copy: admitted and flagged "bought after the last download", because the signature proves the API issued it.
4. **Sync is idempotent.** Each queued scan carries a UUID made on the phone; replaying a batch never records a scan twice. The server applies each offline scan with the same compare-and-set as online scanning.
5. **Conflicts are recorded, not hidden.** If the phone admitted a ticket that another device had already used, the scan is stored as `conflict` and shown to owners and managers (`/organiser/events/{id}/scan-conflicts`), with both devices and times. The phone shows a banner so the gate team knows.
6. **Phone clocks are not trusted blindly:** scan times are capped at the server's "now" and never set earlier than a day before the event starts.
7. **A service worker caches the scanner page and its scripts** (network first for the page, cache first for hashed static files, never for scan calls), so a phone that loses signal can still reopen the scanner. If the API is down but the web server is up, the page renders from the phone's stored copy.

## Consequences

- The gate keeps moving through an outage; the cost is a small, measurable number of possible double entries, each one reported with the devices involved.
- To shrink that window: keep phones online where possible (they sync every 10 seconds), and assign ticket types to specific gates so the same ticket rarely reaches two phones.
- Revocations and new sales reach an offline phone only when it reconnects.
- Short holder names are stored on staff phones; "Stop scanning on this device" wipes the event's data from the phone.
