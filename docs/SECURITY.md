# Security

How Gatepass protects money, tickets and people's data, and what is still open.

## Threats and controls

| Threat | Control | Proof |
|---|---|---|
| Overselling under concurrent purchases | Conditional `UPDATE` per ticket type, all-or-nothing transaction, `CHECK (sold + reserved <= capacity)` | Multi-process race test (ADR 0002) |
| Money taken, no ticket | Three confirm paths (return, webhook, reconciliation), Paystack verify as the only truth, order row lock | 15-process confirm race (ADR 0003) |
| Forged webhooks | HMAC-SHA512 signature, size cap, optional IP allowlist, stored once by body hash | Payment tests |
| Wrong amount paid | Amount, currency and reference must match; else `needs_review`, nothing issued | Payment tests |
| Forged or edited tickets | Ed25519 signature per event; private key encrypted with `APP_KEY` (AES-256-GCM) | Signer tests, server-to-browser test |
| Ticket used twice | Compare-and-set admit; offline double entry recorded as `conflict` | 16-process scan race, 8-process sync race (ADR 0004, 0005) |
| Lost scanner phone | Scan-only token per event, expires after the event, revocable, role re-checked every scan | Scanning tests |
| Password guessing | Login limits per account+IP, per account, per IP; equal-time error for unknown emails | Auth tests |
| Email takeover by sign-up | Email codes required before creating events, inviting, accepting invites or registering scanners | Dashboard API tests |
| Code guessing | 6-digit CSPRNG code, HMAC at rest, bound to the user, 15 min expiry, 5 tries per code, per-account and per-IP limits | Dashboard API tests |
| Invitation link forwarded | Token hashed, single use, 7 day expiry, only for the invited email | Scanning tests |
| IDOR on orders | Random 256-bit order token; wrong token returns 404 | Checkout tests |
| IDOR on events | Role check inside every service function; strangers get 404 | Event, staff and insight tests |
| Browser reading tables through a data API | None is used or needed; own schema that is not exposed, no grants for `anon` and `authenticated`, RLS on with no policies | Schema test; deploy checklist |
| Strangers watching the live counter | Private channel per event; 10 minute token for one channel, issued after a role check, with no more rights than the public key; counts only | Live counter tests |
| Someone else triggering cron | Bearer secret of at least 32 characters, constant-time compare, closed when unset; the work is safe to repeat. The GitHub workflow has no repository permissions, sends the secret only to an https address, follows no redirects and logs neither the secret nor the answer | Security tests, workflow tests |
| SQL injection | Every value is a bound parameter; the SQL helper has no way to splice in text | Security tests |
| Rate limits lost between serverless instances | Counters are rows in Postgres, updated atomically; keys are HMACs | Security tests |
| Work lost when a function dies | Jobs are written in the same transaction as the change; leases and retries | Job tests |
| Stolen browser tokens (XSS) | Session, order and device tokens only in httpOnly cookies, stored hashed in the database (order tokens encrypted); device cookie `SameSite=Strict`. An invitation link's token waits in `sessionStorage` until accepted; it works only for the invited address | Browser checks |
| Cross-site requests to proxies | Next's own check on server actions; same-origin `Origin` check on the scanner's POST routes. The webhook and cron use a signature and a bearer secret instead of cookies | Browser checks |
| Open redirects | Only `checkout.paystack.com` for payment redirects (checked when stored and before redirecting); `?next=` must be a same-site path | Payment tests |
| Tokens in logs or Referer | Claim and invite tokens sent in the URL fragment; `no-referrer` on those pages; codes and tokens waiting in the jobs table are encrypted | Email tests |
| Rate-limit bypass via proxy | `X-Forwarded-For` trusted only on Vercel or for `TRUSTED_PROXY_HOPS` proxies; production refuses to work without either | Security tests |
| Live keys on dev machines | The server refuses non-`sk_test_` Paystack keys outside production, including Vercel previews | Payment tests |
| Clickjacking, sniffing | `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `nosniff` on every response | Browser checks |
| Vulnerable dependencies | `composer audit` and `npm audit` in CI | CI |

## Content Security Policy

The web app sends a CSP that pins scripts, styles, connections, forms and frames to its own origin (plus Paystack checkout as a form target, and the Supabase Realtime websocket if that option is set up). It allows `'unsafe-inline'` scripts because Next.js injects inline bootstrap scripts; the nonce-based alternative would force every page to render dynamically and break the static and partially prerendered pages. This is the main remaining XSS hardening step.

## Known open items

- Nonce-based CSP (see above).
- Organiser registration reveals whether an email already has an account.
- Bots can hold stock without paying within the rate limits; add a CAPTCHA or waiting room if abused.
- Anyone with write access to the GitHub repository can use the cron secret in a workflow of their own. It only triggers work that is safe to repeat. (With the Supabase alternative, `pg_net` also briefly stores it where database logins can read it.)
- On a free plan, enough traffic can use up the database's monthly hours, and the app is then down until the next month. Rate limits and cached event pages slow this down but do not prevent it.
- Public event pages are cached, not rate-limited: a limiter would cost as much database work as the lookup it guards. Use the host's firewall against floods.
- Order searches are in the address bar, so an organiser's search for a buyer's email stays in browser history and host request logs.
- Scans still waiting on a phone are lost if its staff member is removed, or more than 12 hours pass after the event, before it reconnects. A double entry among them is then never reported.
- Offline phones learn about revocations and new sales only when they reconnect.
- Event signing keys cannot be rotated yet (the payload carries a key id, so the format supports it).
- The service worker and camera scanning have not been tested on a real phone over HTTPS.
