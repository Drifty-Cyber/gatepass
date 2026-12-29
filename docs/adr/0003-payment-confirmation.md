# ADR 0003: Paystack verify decides; three paths, one lock

Status: accepted (M3). The class and endpoint names are from the first, Laravel version; the decision still holds in the Next.js app ([ADR 0006](0006-nextjs-backend-on-postgres.md))

## Context

"Money taken but no ticket issued" is the failure buyers remember. It happens when the only path to issuing tickets is fragile: the browser redirect after payment (buyer closes the tab, network drops), or a single webhook (delayed, lost, retried). The opposite failure, issuing twice, happens when those paths race.

## Decision

1. **Three independent paths call the same `ConfirmPayment` action:**
   - the buyer returning from Paystack (`/orders/{id}/return`),
   - the `charge.success` webhook,
   - a scheduled reconciliation job (every 30 minutes since [ADR 0007](0007-neon-and-github-schedule.md)) that asks Paystack about every open payment.
   Any one of them is enough; losing two still issues the tickets.
2. **Paystack's verify endpoint is the only source of truth.** The return URL's query string is ignored (anyone can type it). A webhook with a valid HMAC-SHA512 signature only triggers a verify call; its body is not trusted for status or amount.
3. **Exactly once:** `ConfirmPayment` locks the order row first. Whichever path gets the lock issues the tickets and marks the order paid; every later call sees "already handled". A test races 15 processes on one payment and gets one issue.
4. **Amount, currency and reference must match** the order. If not, nothing is issued, held stock is released and the order is flagged `needs_review`.
5. **Late payments** (hold already expired): take the stock again with the same guarded UPDATE as checkout. If it is gone, or the event was cancelled, refund automatically (`refund_pending`, then `refunded` when Paystack's `refund.processed` webhook arrives). Refund submission retries with backoff. Buyers who had already paid when the event was cancelled are covered by [ADR 0008](0008-cancelling-an-event.md).
6. **One Paystack transaction per order**, using the order reference. The first "Pay" click claims a unique payment row before calling Paystack, so double clicks reuse the same checkout instead of creating a second charge.
7. **Webhooks are stored once** (unique hash of the raw body) and processed on the queue, so Paystack gets a fast 200 and retries are harmless.

## Consequences

- Buyers who pay and close the tab still get tickets: at once from the webhook, or from the next scheduled check if the webhook is lost.
- Organisers never see more tickets sold than capacity, even for late payments.
- A Paystack outage delays confirmation but never loses a payment: reconciliation catches up for 48 hours.
- Tickets are issued inside the same transaction that marks the order paid; the email is queued after commit, so a mail failure cannot undo an issued ticket.
