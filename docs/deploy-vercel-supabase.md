# Deploying on Vercel and Supabase (free plans)

The whole app is one Next.js project in `web/`. Supabase provides Postgres, the every-minute cron and, optionally, the live counter. Every variable is described in [web/.env.example](../web/.env.example). Never paste a secret into chat, an issue or a commit.

## 1. Supabase

1. Create a project in a region near your buyers and save the database password in a password manager. A free account has two active projects; Gatepass keeps to its own schema (`gatepass`), so it can share a project with another app.
2. **Connect** button: copy the **Transaction pooler** URL (port 6543) and the **Session pooler** URL (port 5432).
3. **Project Settings > Database > SSL Configuration**: download the certificate and turn on "Enforce SSL".
4. Leave `gatepass` out of the Data API's exposed schemas (it is out by default).

## 2. Secrets

```sh
cd web && npm ci && npm run keys
```

It prints `APP_KEY`, `CRON_SECRET` and `SUPABASE_JWT_SIGNING_KEY` to your terminal and saves nothing. Back up `APP_KEY`: without it, issued tickets and order links cannot be read.

## 3. Create the tables

Put `DATABASE_URL`, `DATABASE_MIGRATION_URL` and `DATABASE_CA_CERT` in `web/.env.local` (gitignored), then:

```sh
npm run db:migrate
```

Run it again whenever a release adds a file to `web/migrations`, before that release goes live.

## 4. Vercel

1. Import the GitHub repository and set **Root Directory** to `web`. Choose the function region closest to the Supabase region.
2. Add the variables for **Production**: `DATABASE_URL`, `DATABASE_CA_CERT`, `APP_KEY`, `APP_URL`, `CRON_SECRET`, `PAYSTACK_SECRET_KEY` (test key), `SMTP_URL`, `MAIL_FROM`. For the live counter also the four `SUPABASE_*` values.
3. Give **Preview** its own database and `APP_KEY`, or no variables at all. A preview pointed at production data is production. Live Paystack keys are refused on previews.
4. Deploy. The daily cron in `web/vercel.json` is only a backstop.

## 5. Cron and live counter

Open `web/supabase/setup.sql`, replace the two placeholders and run it in the Supabase SQL editor.

For the live counter:

1. **Project Settings > JWT Keys**: create a standby key by importing the value of `SUPABASE_JWT_SIGNING_KEY`. It must be trusted, it does not have to be the key in use.
2. **Realtime > Settings**: turn off "Allow public access".
3. Redeploy, because the address is part of the Content Security Policy built into the app.

## 6. Paystack (test mode)

**Settings > API Keys & Webhooks**: set the test webhook URL to `https://<your-app>/api/webhooks/paystack`. The return address is sent with each payment.

## 7. Check before sharing the link

- [ ] Sign up; the code email arrives.
- [ ] Create and publish an event with a free and a paid ticket type.
- [ ] Buy a free ticket, then a paid one with a Paystack test card. Tickets appear and the email arrives.
- [ ] Pay again and close the tab on Paystack's success page. The email still arrives.
- [ ] Let a hold lapse: the order shows expired and the stock returns within a minute or so.
- [ ] `select * from gatepass.jobs` is empty and nothing has `status = 'dead'`.
- [ ] The dashboard shows "Live" and moves when a ticket is scanned.
- [ ] `https://<project>.supabase.co/rest/v1/orders` with the publishable key and header `Accept-Profile: gatepass` is refused.
- [ ] On a phone: set up the scanner, go to airplane mode, scan, reconnect, see the upload.

## Things to know

- **Pausing.** Supabase pauses free projects after about a week with little activity, and then the whole app is down until you restore it.
- **Jobs that need a person** are rows in `gatepass.jobs` with `status = 'dead'`, and orders with `status = 'needs_review'`. Both are also logged as errors in Vercel.
- **Running elsewhere.** See [DEPLOY.md](DEPLOY.md) for one server with Docker Compose.
