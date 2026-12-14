# Vibe Video app image: the Next.js web app with the pipeline worker inside it.
# It never runs AI-written code itself: renders go to fresh containers of the render
# image (docker/render/Dockerfile), started through the host's Docker socket.
#
# Build (from the repo root; docker-compose.yml does this):
#   docker build -f docker/app/Dockerfile -t vibe-video-app:latest .
# Works on ARM64 (Oracle A1) and x86.

FROM node:22-bookworm-slim

# ffmpeg/ffprobe for probing videos; the Docker CLI to start render containers.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl gnupg \
 && install -m 0755 -d /etc/apt/keyrings \
 && curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian bookworm stable" \
      > /etc/apt/sources.list.d/docker.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends docker-ce-cli \
 && apt-get purge -y gnupg && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/*

# The same path as on the server: render containers bind-mount run folders by their
# host path, so /srv/vibe-video/runs must mean the same folder inside and outside.
WORKDIR /srv/vibe-video

COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/package.json
RUN npm ci --no-audit --no-fund

COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build:web

# Run as uid/gid 10001, the same user as the render containers (VV_SANDBOX_USER), so both
# can write the run folders they share. Docker access comes from the docker group
# (group_add in docker-compose.yml).
RUN groupadd --gid 10001 vv && useradd --uid 10001 --gid 10001 --create-home vv \
 && mkdir -p /srv/vibe-video/runs && chown -R vv:vv /srv/vibe-video/runs apps/web/.next
USER vv

ENV NODE_ENV=production \
    VV_SANDBOX_MODE=docker \
    PORT=3000
EXPOSE 3000

# Migrate, then serve; the worker starts inside the web server (VV_WORKER_IN_WEB=1).
CMD ["sh", "-c", "npm run db:migrate && npm run start:web"]
