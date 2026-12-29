# ADR 0008: Cancelling an event refunds everyone, from a job

Status: accepted

## Context

Cancelling used to stop sales only. Buyers who had already paid got no refund and no email. An event can have thousands of orders, a payment can land at the very moment of cancelling, and money must never be sent back twice or not at all.

## Decision

1. **Cancelling commits with a job.** `cancelEvent` changes the status and writes an `event.cancelled` job in one transaction. The organiser gets an answer at once, and a crash straight after loses nothing.
2. **The job settles paid orders in batches of 200.** In one transaction per batch, tickets become void, orders become `refund_pending` (free ones `cancelled`), and the refunds, refund jobs and email jobs are written. Only orders still `paid` are taken and there is one refund per payment, so repeating it is harmless.
3. **Confirming a payment holds a share lock on the event.** It either commits before the cancellation, and the job finds it, or sees the event cancelled and refunds the buyer itself. Lock order: order, event, ticket types.
4. **Refunds and cancellation emails run after all other jobs**, so buyers of other events do not wait behind them.
5. **The owner can start failed refunds again.** The usual cause is a Paystack balance that is too low. Every retry first looks for an earlier refund at Paystack.

## Consequences

- Sales stop and the gate refuses tickets at once. Refunds follow within minutes for small events. For big ones the 30 minute tick works through the rest.
- Looking for an earlier refund reads at most 1,000 recent refunds. Past that a retry fails rather than risk paying twice, and a person must check it in Paystack.
- Payments that did not match their order (`needs_review` without a refund) are left for a person.
