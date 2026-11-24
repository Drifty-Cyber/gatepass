#!/bin/sh
# Starts one role of the Gatepass API image.
set -eu

role="${1:-web}"

cache() {
  # Configuration comes from the container environment, so cache it at start.
  php artisan config:cache
  php artisan route:cache
  php artisan event:cache
  php artisan view:cache
}

case "$role" in
  web)
    cache
    exec frankenphp php-server --root /app/public --listen :8000
    ;;
  queue)
    cache
    exec php artisan queue:work --tries=3 --backoff=10 --max-time=3600 --sleep=1
    ;;
  scheduler)
    cache
    exec php artisan schedule:work
    ;;
  reverb)
    cache
    exec php artisan reverb:start --host=0.0.0.0 --port=8080
    ;;
  migrate)
    cache
    exec php artisan migrate --force --no-interaction
    ;;
  *)
    # Anything else runs as a one-off command, e.g. `artisan gatepass:load-test check`.
    exec "$@"
    ;;
esac
