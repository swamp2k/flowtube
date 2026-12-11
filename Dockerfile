# Stage 1: Build backend & frontend
FROM node:22-bookworm-slim AS builder

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

COPY package*.json tsconfig.json ./
RUN npm install

COPY web/package*.json ./web/
RUN npm --prefix web install

COPY src ./src
COPY web ./web

RUN npm run build

# Stage 2: Runtime image with Node 22, ffmpeg, and yt-dlp
FROM node:22-bookworm-slim AS runtime

LABEL org.opencontainers.image.source="https://github.com/swamp2k/flowtube" \
      org.opencontainers.image.description="FlowTube — Self-hosted linear YouTube TV tuner for Plex & Jellyfin" \
      net.unraid.docker.webui="http://[IP]:[PORT:8484]/"

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    fonts-dejavu-core \
    python3 \
    curl \
    ca-certificates \
    tzdata \
    && curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
    && chmod a+rx /usr/local/bin/yt-dlp \
    && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    PORT=8484 \
    TZ=Europe/Copenhagen \
    DB_PATH=/data/flowtube.db \
    CACHE_DIR=/tmp/flowtube-cache

RUN npm install -g @getpaseo/cli && mkdir -p /data /tmp/flowtube-cache

COPY package*.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/web/dist ./web/dist

EXPOSE 8484

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD curl -fsS http://127.0.0.1:8484/api/health || exit 1

CMD ["node", "dist/index.js"]
