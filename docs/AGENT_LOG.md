# FlowTube Agent Log

## 2026-12-09 — Initial Build & Unraid Deployment
- **Agent:** Gemini 4 Neon (Medium)
- **Summary of changes:**
  - Scaffolded FlowTube TypeScript monorepo (`src/` Fastify 5 + `better-sqlite3`, `web/` React 19 + Vite + Tailwind v4) with single-container `Dockerfile` (`node:22-bookworm-slim` + `ffmpeg` + `yt-dlp`) and Unraid `docker-compose.yml`.
  - Implemented SQLite schema (`src/db/schema.sql`) matching handover & reference schema.
  - Implemented YouTube ingestion (`src/services/youtube.ts`: Takeout CSV, OPML, URL/@handle/ID resolver, Atom RSS poller, watch-page + `yt-dlp` duration extraction) and Vote-Ratio Bouncer (`src/services/bouncer.ts`: RYD API + like-to-view fallback + `block`/`graveyard`/`allow` + batch re-evaluation).
  - Implemented 24h EPG scheduler (`src/services/scheduler.ts`: per-channel dayparts, graveyard shift enforcement, post-prime-time Jellyfin/YouTube sources with movie-overrun protection, daily `04:00–05:00` maintenance reset window).
  - Implemented M3U (`/playlist.m3u`), XMLTV (`/epg.xml`), and HDHomeRun emulation (`/discover.json`, `/lineup.json`, `/lineup_status.json`, `/device.xml`) for Plex & Jellyfin (`src/services/epg.ts`, `src/routes/tuner.ts`).
  - Implemented lazy on-demand MPEG-TS stream proxy (`src/services/streamer.ts`: zero-drift `seek_offset`, multi-viewer fan-out, seamless slot advancement, 5s disconnect grace period, standby/maintenance slate).
  - Implemented Web UI (`web/src/components/{StatusView,ChannelsView,SourcesView,SettingsView}.tsx`) and REST API (`src/routes/api.ts`).
  - Added Vitest suite (`tests/{ingestion,scheduler,endpoints}.test.ts`).
- **Gotchas / Decisions:**
  - Included HDHomeRun emulation in v1 because Plex is currently running on `tower` while Jellyfin will be installed later.
  - Added watch-page `lengthSeconds` extraction with `yt-dlp --dump-json` fallback so RSS polling stays fast and quota-free.
- **Next steps:**
  - Deploy container to `tower` (`/mnt/user/appdata/flowtube`) and verify live endpoints + Plex tuner discovery.
