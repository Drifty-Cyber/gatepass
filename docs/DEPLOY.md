# Deploying Gatepass

One Linux server running the Docker Compose stack in `infra/`. Caddy terminates HTTPS with automatic Let's Encrypt certificates. This fits an AWS Lightsail instance or a small EC2 instance (2 vCPU, 4 GB RAM is plenty for a portfolio deployment).

```
Internet ──443──▶ Caddy ──▶ web (Next.js)  ──▶ api (Laravel, FrankenPHP) ──▶ Postgres
                    │                               │                    └──▶ Redis
                    ├─▶ api  (/api/v1/webhooks/paystack and /up only)    ▲
                    └─▶ reverb (websocket) ◀── queue worker ─────────────┘
                                               scheduler (expiry, reconciliation)
```

Only Caddy publishes ports. The API is not reachable from the internet except for Paystack webhooks and the health check; the web server calls it over the private Docker network.

## 1. Server

1. Create an Ubuntu 24.04 instance (Lightsail: 4 GB plan; EC2: t3.medium). Attach a static IP.
2. Firewall: allow 22 (your IP only), 80 and 443. Nothing else.
3. Install Docker Engine and the Compose plugin (docs.docker.com/engine/install/ubuntu).
4. Create a non-root deploy user in the `docker` group; disable password SSH login.

## 2. DNS

Create three A records pointing at the static IP:

| Record | Used for |
|---|---|
| `gatepass.example.com` | buyers, organisers, scanner app |
| `api.gatepass.example.com` | Paystack webhooks |
| `ws.gatepass.example.com` | live dashboard websocket |

## 3. Configuration

```sh
git clone <your repo> gatepass && cd gatepass
cp infra/.env.example infra/.env
chmod 600 infra/.env
```

Fill in `infra/.env`:

- `APP_KEY`: `docker compose -f infra/docker-compose.yml run --rm --no-deps api php artisan key:generate --show`
- `DB_PASSWORD`, `REDIS_PASSWORD`: `openssl rand -hex 24`
- `REVERB_APP_ID` (any number), `REVERB_APP_KEY` (`openssl rand -hex 16`), `REVERB_APP_SECRET` (`openssl rand -hex 32`)
- `PAYSTACK_SECRET_KEY`: a test key until you go live. The API refuses live keys unless `APP_ENV=production`, which the stack sets.
- Mail: any SMTP provider (Amazon SES works well on AWS). Verify the sending domain.

The web image bakes the public Reverb key and websocket host into the browser bundle and CSP at build time, so rebuild `web` after changing `REVERB_APP_KEY` or `WS_DOMAIN`.

## 4. Start

```sh
docker compose -f infra/docker-compose.yml --env-file infra/.env up -d --build
docker compose -f infra/docker-compose.yml ps
```

`migrate` runs database migrations and exits; `api` starts after it succeeds. Check `https://gatepass.example.com` and `https://api.gatepass.example.com/up`.

## 5. Paystack

In the Paystack dashboard (test mode first):

- Webhook URL: `https://api.gatepass.example.com/api/v1/webhooks/paystack`
- Callback URL is set per transaction by the API; nothing to configure.
- `PAYSTACK_WEBHOOK_IPS` in `.env.example` lists Paystack's published webhook IPs; keep it in sync with their docs.

## 6. Phone testing

The scanner's camera and service worker need HTTPS, which this deployment provides. On an Android phone with Chrome: sign in at `/login`, open `/scan`, set up the device, then use "Add to home screen". Turn on airplane mode to try offline scanning; turn it off to watch the queue sync.

## 7. Backups

```sh
# Nightly, from cron on the host
docker compose -f infra/docker-compose.yml exec -T postgres \
  pg_dump -U gatepass -Fc gatepass > /backups/gatepass-$(date +%F).dump
```

Copy dumps off the server (for example to S3 with a lifecycle rule) and test a restore before relying on them.

## 8. Updating

```sh
git pull
docker compose -f infra/docker-compose.yml --env-file infra/.env up -d --build
```

## Load test (k6)

Proves the oversell guard under real parallel requests: FrankenPHP serves many requests at once, unlike `php artisan serve`. Run it on a staging copy, never on a live event.

```sh
# 1. Allow the load-test command for this run only
echo "LOAD_TEST_ENABLED=true" >> infra/.env
docker compose -f infra/docker-compose.yml --env-file infra/.env up -d api

# 2. Create an event with 100 seats; prints LOAD_TEST_SLUG and LOAD_TEST_TICKET_TYPE_ID
docker compose -f infra/docker-compose.yml exec api php artisan gatepass:load-test prepare --capacity=100

# 3. 500 buyers race for the 100 seats
LOAD_TEST_SLUG=... LOAD_TEST_TICKET_TYPE_ID=... LOAD_TEST_BUYERS=500 \
  docker compose -f infra/docker-compose.yml --env-file infra/.env --profile loadtest run --rm k6

# 4. Check the database: must print PASS
docker compose -f infra/docker-compose.yml exec api php artisan gatepass:load-test check --slug=...

# 5. Turn it off again
sed -i 's/^LOAD_TEST_ENABLED=true/LOAD_TEST_ENABLED=false/' infra/.env
docker compose -f infra/docker-compose.yml --env-file infra/.env up -d api
```

k6 runs inside the Docker network, which is in `TRUSTED_PROXIES`, so it can give each virtual buyer its own client IP and the per-IP rate limit does not throttle the test. Expected result: exactly 100 seats reserved, 400 "sold out" answers, 0 unexpected answers, and `check` prints PASS. Record the numbers and p95 latency in `docs/load-test-results.md`.
