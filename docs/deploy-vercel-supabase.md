# Alternative: Supabase instead of Neon

> The standard setup is [Vercel, Neon and GitHub Actions](deploy-vercel-neon.md). Use this page only if you want Supabase for the database, a cron every minute, or a counter that updates at once. Follow the standard guide with the differences below.

**Database (step 1).** Create a Supabase project. From the **Connect** button, use the **Transaction pooler** URL (port 6543) for `DATABASE_URL` and the **Session pooler** URL (port 5432) for `DATABASE_MIGRATION_URL`. Under **Project Settings > Database > SSL Configuration**, turn on "Enforce SSL" and download the certificate for `DATABASE_CA_CERT`; Supabase signs with its own authority, so this one is required, on Vercel too. Leave `gatepass` out of the Data API's exposed schemas (it is out by default).

**Schedule (step 5).** Open `web/supabase/setup.sql`, replace the two placeholders and run it in the SQL editor. It calls the tick every minute. Leave the two GitHub settings unset, and the workflow skips.

**Live counter (optional).** The same file has the Realtime policy. Then:

1. `npm run keys -- --supabase` also prints `SUPABASE_JWT_SIGNING_KEY`. Under **Project Settings > JWT Keys**, create a standby key by importing that value. It must be trusted, it does not have to be the key in use.
2. **Realtime > Settings**: turn off "Allow public access".
3. Add the four `SUPABASE_*` values on Vercel and redeploy, because the address is part of the Content Security Policy built into the app.

**Extra checks (step 7).**

- [ ] The dashboard shows "Live" and moves as soon as a ticket is scanned.
- [ ] `https://<project>.supabase.co/rest/v1/orders` with the publishable key and header `Accept-Profile: gatepass` is refused.

**Things to know.** Supabase pauses free projects after about a week with little activity, and then the whole app is down until you restore it. The compute budget in the standard guide does not apply. `pg_net` briefly stores the cron secret where database logins can read it; the secret only triggers work that is safe to repeat.
