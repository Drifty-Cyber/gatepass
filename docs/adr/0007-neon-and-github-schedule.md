# ADR 0007: Neon for the database, GitHub Actions for the clock

Status: accepted. Replaces the hosting choices in points 3, 8 and 9 of ADR 0006. The rest of that ADR stands.

## Context

Each app gets its own free database instead of sharing one Supabase project. Neon Free sleeps after five quiet minutes (7 to 8.5 when measured) and allows 100 CU-hours a month, about 400 running hours. A call every minute would keep it awake all month and use that up in about 17 days. Neon's own `pg_cron` runs only while the compute is awake, so it cannot wake anything.

## Decision

1. **The app must be right without the tick.** It became a safety net that may be 30 minutes away, or skipped:
   - Availability shown to buyers and organisers leaves out holds that have run out, by their end time.
   - Checkout, a late payment and a capacity change release such holds themselves when they need the stock. The conditional `UPDATE` still decides, so this cannot oversell.
   - Emails, webhooks and refunds start right after the response, and the same function stays for two quick retries (about 10 and 60 seconds). Later retries wait for the tick.
   - An order page with an open payment asks Paystack itself, at most once every 10 seconds per order.
2. **A scheduled GitHub workflow calls `/api/cron/tick` every 30 minutes.** It has no repository permissions, uses no third-party action, sends the secret only to an https address and follows no redirects. Vercel's daily cron stays as a backstop.
3. **Runtime traffic uses Neon's pooled URL, migrations the direct one.** The pooler works per transaction, like the one ADR 0006 was written for, so the same rule holds: nothing that outlives a transaction.
4. **Opening a connection is retried, statements never are.** The pool tries up to three times to connect, and tests a connection that sat idle before using it. A statement that was sent may have run, so it is not repeated.
5. **The live counter refreshes every 20 seconds by default**, only while the page is on screen. The scanner's ticket list does the same; scans waiting to upload are always sent. Supabase Realtime stays as an option that is off unless configured.

## Consequences

- The ticks alone use about 43 to 52 of the 100 CU-hours. It was every 15 minutes at first, which measurement showed could use nearly all of them. The deploy guide has the arithmetic and what to do near the limit.
- A buyer who pays, closes the tab and whose webhook is lost gets tickets at the next tick, or as soon as they open their order page.
- Counting lapsed holds adds one indexed subquery per ticket type to event pages, which are cached for 30 seconds.
- A function can stay up for a little over a minute when an email fails.

## Risks

| Risk | Handling |
|---|---|
| GitHub delays or drops runs, or stops the schedule after 60 days without activity in a public repository | Nothing a buyer waits for depends on it; daily Vercel call as a backstop; documented |
| Compute hours run out and the database stops | Budget and settings in the deploy guide. Not prevented by the app: enough traffic, wanted or not, can use the hours up |
| Neon does not document whether idle connections delay sleep | Connections close after 10 seconds idle, but a frozen function cannot close its own. The deploy checklist includes watching the compute go idle |
| Behaviour through Neon's pooler | Nothing session-level is used. Checked end to end against a real project on 24 December 2026, including the first request after a sleep |
