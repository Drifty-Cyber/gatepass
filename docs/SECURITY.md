# Security

How Gatepass protects money, tickets and people's data, and what is still open.

## Threats and controls

| Threat | Control | Proof |
|---|---|---|
| Overselling under concurrent purchases | Conditional `UPDATE` per ticket type, all-or-nothing transaction, `CHECK (sold + reserved <= capacity)` | Multi-process race test (ADR 0002) |
| Money taken, no ticket | Three confirm paths (return, webhook, reconciliation), Paystack verify as the only truth, order row lock | 15-process confirm race (ADR 0003) |
| Forged webhooks | HMAC-SHA512 signature, size cap, optional IP allowlist, stored once by body hash | Payment tests |
| Wrong amount paid | Amount, currency and reference must match; else `needs_review`, nothing issued | Payment tests |
| Forged or edited tickets | Ed25519 signature per event; private key encrypted with `APP_KEY` | Signer tests, PHP-to-browser fixture test |
| Ticket used twice | Compare-and-set admit; offline double entry recorded as `conflict` | 16-process scan race, 8-process sync race (ADR 0004, 0005) |
| Lost scanner phone | Scan-only token per event, expires after the event, revocable, role re-checked every scan | Scanning tests |
| Password guessing | Login limits per account+IP, per account, per IP; equal-time error for unknown emails | Auth tests |
| Email takeover by sign-up | Email codes required before creating events, inviting, accepting invites or registering scanners | Dashboard API tests |
| Code guessing | 6-digit CSPRNG code, HMAC at rest, bound to the user, 15 min expiry, 5 tries per code, per-account and per-IP limits | Dashboard API tests |
| Invitation link forwarded | Token hashed, single use, 7 day expiry, only for the invited email | Scanning tests |
| IDOR on orders | Random 256-bit order token; wrong token returns 404 | Checkout tests |
| IDOR on events | Policies on every endpoint; strangers get 404 | Organiser tests |
| Stolen browser tokens (XSS) | API tokens only in httpOnly cookies on the Next.js server; device cookie `SameSite=Strict` | Browser checks |
| Cross-site requests to proxies | Same-origin `Origin` check on every POST route handler | Browser checks |
| Open redirects | Only `checkout.paystack.com` for payment redirects (checked in API and web); `?next=` must be a same-site path | Payment tests |
| Tokens in logs or Referer | Claim and invite tokens sent in the URL fragment; `no-referrer` on those pages; queued mails with tokens are encrypted | Email tests |
| Rate-limit bypass via proxy | `X-Forwarded-For` trusted only from `TRUSTED_PROXIES` | Checkout tests |
| Live keys on dev machines | API refuses non-`sk_test_` Paystack keys outside production | Payment tests |
| Clickjacking, sniffing | `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `nosniff` on API and web | Header tests |
| Vulnerable dependencies | `composer audit` and `npm audit` in CI | CI |

## Content Security Policy

The web app sends a CSP that pins scripts, styles, connections, forms and frames to its own origin (plus the Reverb websocket and Paystack checkout as a form target). It allows `'unsafe-inline'` scripts because Next.js injects inline bootstrap scripts; the nonce-based alternative would force every page to render dynamically and break the static and partially prerendered pages. This is the main remaining XSS hardening step.

## Known open items

- Nonce-based CSP (see above).
- Organiser registration reveals whether an email already has an account.
- Bots can hold stock without paying within the rate limits; add a CAPTCHA or waiting room if abused.
- Offline phones learn about revocations and new sales only when they reconnect.
- Event signing keys cannot be rotated yet (the payload carries a key id, so the format supports it).
- The service worker and camera scanning have not been tested on a real phone over HTTPS.
