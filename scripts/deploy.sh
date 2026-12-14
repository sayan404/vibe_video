#!/usr/bin/env bash
# Deploys (or updates) Vibe Video on the server: pull, rebuild, restart, health check.
# Run from anywhere:  /srv/vibe-video/scripts/deploy.sh
set -euo pipefail
cd "$(dirname "$0")/.."

[ -f apps/web/.env ] || { echo "Missing apps/web/.env (see docs/DEPLOY.md, step 6)."; exit 1; }
[ -f .env ] || { echo "Missing ./.env with DOCKER_GID (see docs/DEPLOY.md, step 6)."; exit 1; }

echo "==> Pulling the latest code"
git pull --ff-only

echo "==> Building the render image (Manim + LaTeX; slow the first time)"
docker build -f docker/render/Dockerfile -t vibe-video-render:latest python/manim_renderer

echo "==> Building the app image"
export VV_VERSION="$(git rev-parse --short HEAD)"
docker compose build app

PROFILE="domain"
grep -q '^CLOUDFLARE_TUNNEL_TOKEN=.\+' .env || PROFILE="quick"
echo "==> Starting (tunnel: $PROFILE)"
docker compose --profile "$PROFILE" up -d --remove-orphans

echo "==> Waiting for the app to answer"
for i in $(seq 1 60); do
  if curl -fsS http://127.0.0.1:3000/api/health >/dev/null 2>&1; then
    curl -fsS http://127.0.0.1:3000/api/health; echo
    [ "$PROFILE" = "quick" ] && echo "Temporary URL:" && docker compose logs quick-tunnel 2>&1 | grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' | tail -1
    docker image prune -f >/dev/null
    echo "==> Deployed $VV_VERSION"
    exit 0
  fi
  sleep 5
done
echo "The app did not become healthy. Last logs:"
docker compose logs --tail 80 app
exit 1
