# ADR 0002: Hold stock with a conditional UPDATE, not a check-then-write

Status: accepted (M2). The class and endpoint names are from the first, Laravel version; the decision still holds in the Next.js app ([ADR 0006](0006-nextjs-backend-on-postgres.md))

## Context

Popular events go on sale at a set time and hundreds of buyers press "buy" in the same second. The classic bug reads remaining stock, checks it in application code, then writes: two requests both read "1 left" and both succeed. Payment happens later (Paystack, M3), so stock must be held while the buyer pays, and released if they never do.

## Decision

1. **Reserve with one conditional statement per ticket type:**
   `UPDATE ticket_types SET reserved = reserved + :q WHERE id = :id AND sold + reserved + :q <= capacity`.
   Postgres row-locks the row for the UPDATE and re-evaluates the WHERE clause against the latest committed version, so concurrent buyers queue on the row and each sees the true remaining stock. Zero rows updated means not enough stock.
2. **All or nothing:** every ticket type in an order is reserved in one transaction, in ascending id order so two multi-type orders cannot deadlock.
3. **Backstop:** a `CHECK (sold + reserved <= capacity)` constraint makes overselling impossible even if a future code path forgets the guard.
4. **Holds expire after 15 minutes.** A scheduled job releases them. Release is a compare-and-set on the order (`WHERE status = 'pending'`), so expiry, buyer cancellation and a late payment (M3) cannot release the same stock twice.
5. **Idempotency-Key header is required on checkout.** A retried request returns the original order instead of holding more stock. Reusing a key for a different request is refused.

Rejected: `SELECT ... FOR UPDATE` then update (two round trips holding the lock, same result); Redis counters (a second source of truth that can drift from Postgres); optimistic version columns (retries under contention make the on-sale rush worse).

## Proof

`tests/Concurrency` starts many separate PHP processes, each with its own database connection, released at the same instant. 60 buyers racing for 20 tickets never hold more than 20, and 20 processes racing to release one hold release it exactly once. Removing the capacity guard makes the test fail, so it detects the bug it is meant to catch.

## Consequences

- Hot ticket types serialise on one row. Fine at this scale; a very large on-sale would need a queue in front of checkout.
- Bots can hold stock without paying. Mitigated by per-IP and per-email rate limits and at most two open holds per email per event; a CAPTCHA or queue is the next step if abused.
