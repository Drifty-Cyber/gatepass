> For the original Laravel API only. To deploy the current app, see [deploy-vercel-supabase.md](deploy-vercel-supabase.md).

# Free demo deploy: Render (API) + Vercel (web)

A zero-cost alternative to the single-VM stack in [DEPLOY.md](DEPLOY.md).

```
Browser ──▶ Vercel (Next.js, root directory web/)
               │  server-side fetch with the bearer token from the httpOnly cookie
               ▼
           Render web service (Frankfurt, free, one Docker container)
             FrankenPHP on $PORT ── /app/*  ──▶ Reverb 127.0.0.1:8080 (websocket)
                                 └─ else   ──▶ Laravel API (incl. /up)
             queue worker (1) and scheduler, all under supervisord
               │                     │
               ▼                     ▼
     shared Render Postgres    shared Render Key Value (25 MB)
     (schema "gatepass")       (db 0, prefix gatepass_)
```

The browser opens a websocket straight to the Render service for the live dashboard counter; every other API call goes through the Next.js server.

## Render web service

| Setting | Value |
|---|---|
| Runtime | Docker |
| Region | Frankfurt |
| Plan | Free |
| Dockerfile path | `./infra/render/Dockerfile` |
| Docker build context | `.` (repository root) |
| Start command | leave empty: the image's entrypoint runs `infra/render/entrypoint.sh` |
| Health check path | `/up` |

On every start, the entrypoint:
1. Adds `base64:` to `APP_KEY` if it's missing and checks that the key decodes to 32 bytes.
2. Caches config, routes, events and views.
3. Creates the `DB_SEARCH_PATH` schema if it's missing (`CREATE SCHEMA IF NOT EXISTS`). It retries while the database wakes up.
4. Runs `migrate --force`.
5. Starts supervisord.

Nothing is ever dropped or reset. The port only opens after migrations finish, so the first deploy and cold starts take longer than the health check grace period of a warm service.

### Environment variables (Render)

Kinds:
- **generated**: Render `generateValue`.
- **database**: `fromDatabase`.
- **key value**: `fromService` on the Key Value instance.
- **plain**: a fixed value. A plain value marked "image default" is already set in the Dockerfile and only needs setting to override it.
- **after deploy**: a URL you fill in once the other side has a domain.

| Variable | Kind | Value |
|---|---|---|
| `APP_KEY` | generated | `generateValue: true` (the entrypoint adds `base64:`) |
| `REVERB_APP_SECRET` | generated | `generateValue: true` |
| `DATABASE_URL` | database | shared Postgres, `property: connectionString` (internal URL) |
| `REDIS_URL` | key value | shared Key Value, `property: connectionString` (internal URL) |
| `APP_URL` | after deploy | `https://<render-service>.onrender.com` |
| `WEB_URL` | after deploy | `https://<vercel-domain>` (Paystack return links, email links, CORS default) |
| `REVERB_ALLOWED_ORIGINS` | after deploy | `<vercel-domain>` (host only, no scheme; comma separate several) |
| `SANCTUM_STATEFUL_DOMAINS` | after deploy | `<vercel-domain>` (unused by bearer-token auth, set for completeness) |
| `CORS_ALLOWED_ORIGINS` | after deploy, optional | defaults to `WEB_URL`; set to add Vercel preview origins |
| `REVERB_APP_ID` | plain | any number, e.g. `100001` |
| `REVERB_APP_KEY` | plain | public websocket key: random letters and digits (`openssl rand -hex 16`). Must equal Vercel's `NEXT_PUBLIC_REVERB_APP_KEY`. Not a secret, but don't commit it. Don't use `generateValue`: its base64 output can contain `/`, which breaks the websocket path. |
| `MAIL_FROM_ADDRESS` | plain | e.g. `tickets@example.com` |
| `PAYSTACK_SECRET_KEY` | plain, leave blank | blank = checkout shows "unavailable"; add an `sk_test_...` key later |
| `PAYSTACK_WEBHOOK_IPS` | plain, optional | blank, or Paystack's published webhook IPs |
| `APP_ENV` | plain, image default | `production` |
| `APP_DEBUG` | plain, image default | `false` |
| `LOG_CHANNEL` | plain, image default | `stderr` |
| `DB_SEARCH_PATH` | plain, image default | `gatepass` |
| `REDIS_DB` | plain, image default | `0` |
| `REDIS_CACHE_DB` | plain, image default | `0` (shared instance: everything in db 0, separated by prefix) |
| `REDIS_PREFIX` | plain, image default | `gatepass_` |
| `CACHE_STORE` | plain, image default | `redis` |
| `QUEUE_CONNECTION` | plain, image default | `redis` |
| `SESSION_DRIVER` | plain, image default | `array` (the API is stateless) |
| `BROADCAST_CONNECTION` | plain, image default | `reverb` |
| `MAIL_MAILER` | plain, image default | `log` (free services cannot send SMTP) |
| `REVERB_HOST` / `REVERB_PORT` / `REVERB_SCHEME` | plain, image default | `127.0.0.1` / `8080` / `http` (in-container broadcast target) |
| `TRUSTED_PROXIES` | plain, image default | `10.0.0.0/8,172.16.0.0/12,192.168.0.0/16` (Render's internal load balancer) |
| `FRANKENPHP_THREADS` | plain, image default | `3` |
| `PORT` | set by Render | do not set |

### Key Value

Queues live in Redis, so the instance should not evict keys under memory pressure. Use `maxmemoryPolicy: noeviction` if the shared instance allows it. Gatepass keeps its Redis use small: cache entries are rate-limit counters, and queue jobs are short-lived emails and broadcasts.

## Vercel project

| Setting | Value |
|---|---|
| Framework | Next.js |
| Root Directory | `web` |
| Build / install commands | defaults (`npm install`, `next build`) |
| Node.js | 24.x |

`next.config.ts` drops `output: "standalone"` when `VERCEL` is set, so Vercel packages the app its own way. The Docker image still gets the standalone build.

### Environment variables (Vercel)

| Variable | Kind | Value |
|---|---|---|
| `GATEPASS_API_URL` | after deploy | `https://<render-service>.onrender.com/api/v1` (server-side only) |
| `NEXT_PUBLIC_REVERB_APP_KEY` | plain | same value as Render `REVERB_APP_KEY` |
| `NEXT_PUBLIC_REVERB_HOST` | after deploy | `<render-service>.onrender.com` |
| `NEXT_PUBLIC_REVERB_PORT` | plain | `443` |
| `NEXT_PUBLIC_REVERB_SCHEME` | plain | `https` |

Nothing defaults to localhost in a production build:
- If `GATEPASS_API_URL` is missing, pages fail loudly.
- If the `NEXT_PUBLIC_REVERB_*` values are missing, the live counter falls back to polling.

`NEXT_PUBLIC_*` values, and the CSP `connect-src` built from them, are baked in at build time, so **redeploy Vercel after changing them**.

## Order of work (in the dashboards)

There's no Blueprint file in the repository, so everything below is done by hand in the Render and Vercel dashboards.

1. **Render: database and Key Value.** Use the existing shared free Postgres and Key Value instances in Frankfurt, or create them there. Copy each one's **internal** connection URL.
2. **Render: web service.** Choose New > Web Service, connect `Drifty-Cyber/gatepass`, branch `main`, and fill in the settings from the table above:
   - Runtime: Docker
   - Dockerfile path: `./infra/render/Dockerfile`
   - Docker build context: `.`
   - Region: Frankfurt
   - Plan: Free
   - Health check path: `/up`
3. **Render: environment.** Add the variables from the Render table:
   - Paste the two internal URLs as `DATABASE_URL` and `REDIS_URL`.
   - Generate values for `APP_KEY` and `REVERB_APP_SECRET`: the dashboard's "Generate" button works, or use `openssl rand -base64 32`.
   - Set `REVERB_APP_KEY` with `openssl rand -hex 16`.
   - Put placeholders in the "after deploy" values for now.
4. **Render: deploy.** Wait for the deploy to finish (the first one takes several minutes), then check that `https://<render-service>.onrender.com/up` returns 200.
5. **Vercel.** Import the same repository with Root Directory `web`. Add the Vercel variables, pointing at the Render URL, then deploy.
6. **Connect them.** Put the Vercel domain into Render's `WEB_URL`, `REVERB_ALLOWED_ORIGINS` and `SANCTUM_STATEFUL_DOMAINS`, and set `APP_URL` to the Render URL. Save and redeploy Render, because config is cached at start.
7. **Check.** Open an event page on Vercel and then the organiser dashboard. The "Live" indicator shows when the websocket connects.

## Behaviour on the free plan

- **Sleep:** the Render service sleeps after about 15 minutes without traffic. The first request then waits roughly a minute while the container boots and runs migrations. While asleep, the scheduler doesn't run; expired holds are released on the next wake.
- **Email:** with `MAIL_MAILER=log`, emails (sign-up codes, tickets, staff invitations) are written to the Render log instead of being sent. Only someone with access to the Render dashboard can complete a sign-up.
- **Payments:** with no `PAYSTACK_SECRET_KEY`:
  - The event page says checkout is unavailable.
  - The API refuses paid orders with `503 payments_unavailable` before holding any seats.
  - Reconciliation skips itself.
  - Free tickets still work.
  - Webhooks are always rejected, because a signature can't be valid without a key.
- **Client IPs:** Vercel functions have no fixed outbound IPs, so the API can't safely trust the buyer IP that the web server forwards. It trusts only Render's internal proxy (`TRUSTED_PROXIES`). Per-IP rate limits therefore apply per Vercel egress IP, not per buyer. Per-account and per-email limits are unaffected.
- **Demo data:** the demo seeder refuses to run in production, and free services have no shell. Create an organiser through `/register`, using the code from the Render log, then create and publish an event.
