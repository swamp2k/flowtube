# FlowTube — Agent Reference

## Stack & Layout
- **Runtime:** Single Docker container (`node:22-bookworm-slim` + `ffmpeg` + `yt-dlp`) on port `8484`.
- **Backend:** TypeScript, Fastify 5, `better-sqlite3` (`src/`).
- **Frontend:** React 19, Vite, Tailwind CSS v4 (`web/`), served statically by Fastify from `web/dist`.
- **Database:** SQLite (`DB_PATH`, default `/data/flowtube.db`), schema in `src/db/schema.sql`.

## Commands
- `npm install && npm --prefix web install` — install dependencies
- `npm run dev` — backend dev server (`tsx watch src/index.ts`)
- `npm run dev:web` — frontend Vite dev server (proxies `/api` to `:8484`)
- `npm run typecheck` — TypeScript check for server and web
- `npm run build` — compile backend (`dist/`) and frontend (`web/dist/`)
- `npm test` — run Vitest test suite (`tests/`)

## Key Endpoints
- `GET /playlist.m3u` — M3U channel playlist (Jellyfin/IPTV)
- `GET /epg.xml` — 24-hour XMLTV EPG guide
- `GET /stream/:channelId` — Lazy on-demand MPEG-TS stream proxy with zero-drift `seek_offset`
- `GET /discover.json`, `/lineup_status.json`, `/lineup.json`, `/device.xml` — HDHomeRun tuner emulation (Plex)
- `GET /api/*` — Web UI REST API (`health`, `status`, `settings`, `sources`, `channels`, `dayparts`, `schedule`, `director`, `acquisitions`, `plex`, `jellyfin`, `sonarr`, `radarr`, `copyarr`)

## Env Vars
- `PORT` (default `8484`)
- `DB_PATH` (default `./data/flowtube.db`, `/data/flowtube.db` in Docker)
- `CACHE_DIR` (default `/tmp/flowtube-cache`)
- `TZ` (default `Europe/Copenhagen` in Docker)
- `HOST_URL` (optional public base URL override for M3U/HDHR links; auto-detected from request `Host` header when unset)
- `SONARR_URL`, `SONARR_API_KEY`, `RADARR_URL`, `RADARR_API_KEY`, `COPYARR_URL` (optional env fallbacks for the Acquisitions Desk; normally stored in SQLite `settings`)
