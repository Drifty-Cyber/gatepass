# Deploying Gatepass on one server

An alternative to [Vercel and Supabase](deploy-vercel-supabase.md): the Docker Compose stack in `infra/` on one Linux machine (2 GB of memory is enough).

```
Internet ──443──▶ Caddy ──▶ web (Next.js: pages and backend) ──▶ Postgres
                                 ▲
                  cron ──────────┘ every minute
```

1. **Server.** Ubuntu 24.04, a static IP, firewall open on 22 (your IP only), 80 and 443. Install Docker Engine with the Compose plugin. Use a non-root deploy user and disable password SSH login.
2. **DNS.** One A record for the site.
3. **Configuration.** `cp infra/.env.example infra/.env && chmod 600 infra/.env`, then fill it in. `cd web && npm run keys` makes `APP_KEY` and `CRON_SECRET`; `openssl rand -hex 24` makes `DB_PASSWORD`. Back up `APP_KEY`.
4. **Start.** `docker compose -f infra/docker-compose.yml --env-file infra/.env up -d --build`. The `migrate` container updates the database and exits before the app starts.
5. **Paystack** (test mode first). Webhook URL: `https://<your domain>/api/webhooks/paystack`.
6. **Phones.** The scanner's camera and offline mode need HTTPS, which Caddy provides. Open `/scan` on the phone, set up the device, add it to the home screen, then try airplane mode.
7. **Backups.** Nightly, and copy the dumps off the server:

   ```sh
   docker compose -f infra/docker-compose.yml exec -T postgres pg_dump -U gatepass -Fc gatepass > gatepass-$(date +%F).dump
   ```

The live counter polls every 20 seconds in this setup, since it has no Supabase Realtime.

## The Laravel version

`api/` still holds the original Laravel API, with its Dockerfile, tests, k6 load test (`infra/load/`) and Render image (`infra/render/`). The web app no longer calls it. Its Compose stack is in git history before the Next.js migration.
