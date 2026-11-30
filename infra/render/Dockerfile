# Gatepass backend for one free Render web service.
#
# One container runs everything the API needs, under supervisord:
#   FrankenPHP (HTTP API on $PORT, which also proxies the Reverb websocket),
#   Reverb (127.0.0.1:8080), one queue worker and the scheduler.
#
# Build context is the repository root:
#   docker build -f infra/render/Dockerfile .
# The multi-container stack for a VM is still api/Dockerfile + infra/docker-compose.yml.

# --- Composer dependencies (no dev packages) ---------------------------------
FROM composer:2 AS vendor
WORKDIR /app
COPY api/composer.json api/composer.lock ./
RUN composer install --no-dev --no-interaction --prefer-dist --no-scripts --no-autoloader \
      --ignore-platform-req=ext-*
COPY api/ .
RUN composer dump-autoload --no-dev --optimize --classmap-authoritative --no-scripts

# --- Runtime -----------------------------------------------------------------
FROM dunglas/frankenphp:1-php8.4-alpine

RUN install-php-extensions pdo_pgsql redis intl pcntl opcache zip \
 && apk add --no-cache supervisor \
 && addgroup -S gatepass && adduser -S -G gatepass -h /app gatepass

WORKDIR /app
COPY --from=vendor --chown=gatepass:gatepass /app /app
COPY api/docker/php.ini /usr/local/etc/php/conf.d/zz-gatepass.ini
COPY infra/render/php.ini /usr/local/etc/php/conf.d/zz-render.ini
COPY infra/render/Caddyfile /etc/frankenphp/Caddyfile
COPY infra/render/supervisord.conf /etc/gatepass/supervisord.conf
COPY --chmod=0755 infra/render/entrypoint.sh /usr/local/bin/gatepass-render

# Writable paths only; the code stays read-only to the app user. Caddy keeps
# its state under /data and /config, so the app user needs those too.
RUN rm -rf .env storage/logs/* bootstrap/cache/*.php tests \
 && chown -R gatepass:gatepass storage bootstrap/cache \
 && mkdir -p /data/caddy /config/caddy \
 && chown -R gatepass:gatepass /data /config

# Safe defaults for the free deploy. The Render Blueprint can override any of them.
ENV APP_ENV=production \
    APP_DEBUG=false \
    LOG_CHANNEL=stderr \
    LOG_LEVEL=info \
    DB_CONNECTION=pgsql \
    DB_SEARCH_PATH=gatepass \
    REDIS_CLIENT=phpredis \
    REDIS_DB=0 \
    REDIS_CACHE_DB=0 \
    REDIS_PREFIX=gatepass_ \
    CACHE_STORE=redis \
    QUEUE_CONNECTION=redis \
    SESSION_DRIVER=array \
    BROADCAST_CONNECTION=reverb \
    MAIL_MAILER=log \
    REVERB_HOST=127.0.0.1 \
    REVERB_PORT=8080 \
    REVERB_SCHEME=http \
    TRUSTED_PROXIES=10.0.0.0/8,172.16.0.0/12,192.168.0.0/16 \
    FRANKENPHP_THREADS=3 \
    PORT=10000

USER gatepass
EXPOSE 10000

ENTRYPOINT ["gatepass-render"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/up" >/dev/null 2>&1 || exit 1
