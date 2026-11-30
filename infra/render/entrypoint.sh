#!/bin/sh
# Boots the single-container Gatepass backend on Render:
# fix up env, cache config, create the schema, migrate, then start every
# process under supervisord. Never drops or resets anything.
set -eu
cd /app

fail() {
  echo "gatepass: $1" >&2
  exit 1
}

# Render's generateValue gives a base64 256-bit value without Laravel's prefix.
[ -n "${APP_KEY:-}" ] || fail "APP_KEY is not set"
case "$APP_KEY" in
  base64:*) ;;
  *) APP_KEY="base64:$APP_KEY" ;;
esac
export APP_KEY
php -r '$k = base64_decode(substr(getenv("APP_KEY"), 7), true); exit($k !== false && strlen($k) === 32 ? 0 : 1);' \
  || fail "APP_KEY must decode to 32 bytes"

[ -n "${DATABASE_URL:-}${DB_URL:-}${DB_HOST:-}" ] || fail "DATABASE_URL is not set"

# Broadcasts go from the queue worker to Reverb inside this container.
export REVERB_HOST="${REVERB_HOST:-127.0.0.1}" REVERB_PORT="${REVERB_PORT:-8080}" REVERB_SCHEME="${REVERB_SCHEME:-http}"

php artisan config:cache
php artisan route:cache
php artisan event:cache
php artisan view:cache

# The database may still be waking up on a cold start: retry a few times.
attempt=1
until php artisan gatepass:ensure-schema; do
  [ "$attempt" -ge 10 ] && fail "could not reach the database"
  attempt=$((attempt + 1))
  sleep 3
done

php artisan migrate --force --no-interaction

exec supervisord -c /etc/gatepass/supervisord.conf
