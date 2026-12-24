# Deploying on Vercel, Neon and GitHub Actions (free plans)

The whole app is one Next.js project at the repository root. Neon is its own Postgres database, and a scheduled GitHub workflow is its clock. Every variable is described in [.env.example](../.env.example). Never paste a secret into chat, an issue or a commit. Prefer Supabase? See the [alternative setup](deploy-vercel-supabase.md).

## 1. Neon

1. Create a project for Gatepass alone, on Postgres 17 or 18, in a region near your buyers.
2. Set the compute size to **0.25 CU for both minimum and maximum**. Autoscaling uses the free hours faster.
3. **Connect** button: copy the URL with connection pooling **on** (its host contains `-pooler`) for `DATABASE_URL`, and with it **off** for `DATABASE_MIGRATION_URL`.
4. Leave the Neon Data API off. The app does not use it.

Certificates are always checked. Neon's come from a public authority that Node already trusts, so leave `DATABASE_CA_CERT` empty.

## 2. Secrets

```sh
npm ci && npm run keys
```

It prints `APP_KEY` and `CRON_SECRET` to your terminal and saves nothing. Back up `APP_KEY`: without it, issued tickets and order links cannot be read.

## 3. Create the tables

Put `DATABASE_URL` and `DATABASE_MIGRATION_URL` in `.env.local` (gitignored), then:

```sh
npm run db:migrate
```

Run it again whenever a release adds a file to `migrations`, before that release goes live. It must use the direct URL.

## 4. Vercel

1. Import the GitHub repository and leave **Root Directory** as the repository root. Choose the function region closest to the Neon region.
2. Add the variables for **Production**: `DATABASE_URL`, `APP_KEY`, `APP_URL`, `CRON_SECRET`, `PAYSTACK_SECRET_KEY` (test key), `SMTP_URL`, `MAIL_FROM`.
3. Give **Preview** its own database and `APP_KEY`, or no variables at all. A preview pointed at production data is production. Live Paystack keys are refused on previews.
4. Deploy. The daily cron in `vercel.json` is only a backstop.

## 5. The schedule

[`.github/workflows/cron.yml`](../.github/workflows/cron.yml) calls `/api/cron/tick` every 30 minutes. In the GitHub repository, open **Settings > Secrets and variables > Actions** and add:

| Kind | Name | Value |
|---|---|---|
| Secret | `GATEPASS_CRON_SECRET` | The same value as `CRON_SECRET` on Vercel |
| Variable | `GATEPASS_APP_URL` | `https://<your-app>`, with no path |

Until both exist, runs skip without failing. To test, open **Actions > Scheduled tick > Run workflow** and look for "Tick done."

Limits set by GitHub:

- The schedule runs **only from the default branch**, so nothing happens until the workflow is merged.
- Runs can start late, and at busy times GitHub drops some. Do not count on exactly 30 minutes.
- In a public repository, GitHub **turns scheduled workflows off after 60 days without repository activity**. Turn it back on from the Actions tab. The daily Vercel cron keeps going.
- Runs are free in a public repository. In a private one each run is billed as at least one minute, about 1,460 a month, which is most of a free account's 2,000 and shared with CI.

What waits for a tick is only what nobody is watching: later retries of an email or refund after two quick ones failed, payments whose buyer left and whose webhook was lost, and tidying up. Lapsed holds go back on sale by themselves (see [ADR 0007](adr/0007-neon-and-github-schedule.md)).

## 6. Paystack (test mode)

**Settings > API Keys & Webhooks**: set the test webhook URL to `https://<your-app>/api/webhooks/paystack`. The return address is sent with each payment.

## 7. Check before sharing the link

- [ ] Sign up; the code email arrives.
- [ ] Create and publish an event with a free and a paid ticket type.
- [ ] Buy a free ticket, then a paid one with a Paystack test card. Tickets appear and the email arrives.
- [ ] Pay again and close the tab on Paystack's success page. The email still arrives.
- [ ] Let a hold on the last tickets lapse: the order shows expired, and the event page offers them again within a minute or so, before the next tick.
- [ ] `select * from gatepass.jobs` is empty and nothing has `status = 'dead'`.
- [ ] The dashboard counter says "Updates every 20s" and moves when a ticket is scanned.
- [ ] Run the schedule by hand; it ends with "Tick done."
- [ ] Close every Gatepass tab. Neon shows the compute as idle within about ten minutes, if no tick runs in between. Then open an event page: it loads.
- [ ] On a phone: set up the scanner, go to airplane mode, scan, reconnect, see the upload.

## The compute budget

Neon Free gives each project 100 CU-hours a month: about 400 running hours at 0.25 CU, out of roughly 730 in a month. Neon documents sleep after five quiet minutes. Measured on this project on 24 December 2026, the compute was still awake after 7 minutes and asleep after 8.5. **When the hours run out the database stops until the next month**, so watch the usage page.

- Every tick therefore keeps the database awake for 7 to 8.5 minutes. **Every 30 minutes, that alone is about 43 to 52 of the 100 CU-hours** (some 1,460 ticks a month at 0.25 CU). Hourly would be 21 to 26, and every 15 minutes 85 to 100, which leaves nothing for visitors. To change it, edit the `cron` line in the workflow; `7 * * * *` is hourly.
- That leaves visitors roughly 190 to 230 running hours a month. An organiser's dashboard or a scanner that is on screen keeps the database awake; hidden and closed tabs do not. Close dashboards after the event.
- An external uptime monitor that opens a page reading the database would use up the hours. Do not point one at the app.
- The first request after a sleep takes a little longer. The app waits for the database and tries again by itself.

Before a large event, consider a month on a paid plan: running out of hours on the day would close the gate's online checks and all sales.

## Things to know

- **Jobs that need a person** are rows in `gatepass.jobs` with `status = 'dead'`, and orders with `status = 'needs_review'`. Both are also logged as errors in Vercel.
- **Changing `CRON_SECRET`:** change it on Vercel, redeploy, then change the GitHub secret. Runs in between fail with status 401.
- **Running elsewhere.** See [DEPLOY.md](DEPLOY.md) for one server with Docker Compose.
