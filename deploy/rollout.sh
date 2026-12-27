#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

# Run from a file, with no SSH input for Compose or the backup subprocesses.
exec </dev/null
if [[ "${COMPOSE_CHANGED}" == true || "${CADDY_CHANGED}" == true ]]; then
  docker compose -f docker-compose.yml -f docker-compose.prod.yml -f deploy/validate-caddy.yml \
    run --rm --no-deps -T caddy caddy validate --config /etc/xeoncraft-deploy/Caddyfile --adapter caddyfile
fi

if [[ "${BUILD_SERVER_IMAGE}" == true || "${COMPOSE_CHANGED}" == true ]]; then
  deploy/backup-sqlite.sh pre-deploy
  if [[ "${BUILD_SERVER_IMAGE}" == true ]]; then
    docker compose pull server
  fi
  docker compose up -d --no-deps --wait server
fi

if [[ "${LIVEKIT_CHANGED}" == true ]]; then
  docker compose up -d --no-deps --wait --force-recreate livekit
elif [[ "${COMPOSE_CHANGED}" == true ]]; then
  docker compose up -d --no-deps --wait livekit
fi

if [[ "${COMPOSE_CHANGED}" == true ]]; then
  docker compose up -d --no-deps --wait caddy
fi
if [[ "${CADDY_CHANGED}" == true ]]; then
  # Compose can reuse a container whose in-memory routes still reflect the old file.
  docker compose exec -T caddy caddy reload --config /etc/xeoncraft-deploy/Caddyfile --adapter caddyfile
fi

# The HTTP API can be healthy even when the native publisher route is missing.
docker compose exec -T caddy wget -qO- http://127.0.0.1:2019/config/apps/http/servers/ \
  | grep -F '"/rtc-native/rtc"' >/dev/null || {
    echo "Missing native screen sharing route in the running Caddy configuration" >&2
    exit 1
  }
