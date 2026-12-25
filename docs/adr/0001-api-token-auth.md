# ADR 0001: Bearer tokens from the API, held server-side by the web app

Status: superseded by [ADR 0006](0006-nextjs-backend-on-postgres.md). There is no separate API any more; tokens are still kept in httpOnly cookies, out of browser JavaScript

## Context

Three clients talk to the API: the Next.js organiser/buyer app, the scanner PWA (must work offline), and later possibly a mobile app. The API and web app run on different origins in development and may in production.

## Decision

The API issues Sanctum personal access tokens with an expiry (7 days by default). The Next.js app keeps the token in an httpOnly, Secure, SameSite=Lax cookie and calls the API from its server side, so browser JavaScript never sees the token. The scanner gets a separate device token scoped to one event (M4/M5), which it must store in IndexedDB to work offline.

## Consequences

- No CSRF exposure on the API itself, since it does not read cookies.
- XSS in the web app cannot read organiser tokens.
- Scanner device tokens are readable by the PWA, so they are narrow (one event, scan-only), revocable and stored hashed on the server.
- Logout revokes the token server-side; expired tokens are rejected.

## Update (M4)

Scanner device tokens also stay out of browser JavaScript: the web app holds them in a `SameSite=Strict`, httpOnly cookie scoped to the event's scanner pages and proxies scans through a same-origin route. See ADR 0004.
