# Architecture Decisions

## 2026-12-09 — TypeScript (Fastify + better-sqlite3) + React/Vite in Single Container
- **Context:** FlowTube needs to run as a single lightweight Unraid Docker container with SQLite, `ffmpeg`, `yt-dlp`, low-latency HTTP MPEG-TS streaming, and a clean Web UI.
- **Why:** Fastify + `better-sqlite3` provides synchronous, reliable SQLite access with zero external services and clean Node stream piping for multi-viewer MPEG-TS fan-out. Sharing TypeScript across server and React frontend keeps types and builds simple.
- **Trade-offs / Gotchas:** `better-sqlite3` requires native compilation in the Docker builder stage (`python3 make g++`), which is kept out of the final runtime image via multi-stage builds.

## 2026-12-09 — Include HDHomeRun Emulation in v1
- **Context:** Plex is currently installed on `tower` while Jellyfin will be added later. Plex Live TV & DVR natively discovers/connects to HDHomeRun tuners (`/discover.json`, `/lineup.json`, `/lineup_status.json`, `/device.xml`) alongside XMLTV.
- **Why:** Adding HDHomeRun endpoints lets Plex tune FlowTube channels out of the box without needing xTeVe/Threadfin as a proxy.
- **Trade-offs / Gotchas:** Plex expects a stable `DeviceID` (8 hex chars) and `GuideNumber` matching the XMLTV channel IDs/numbers.

## 2026-12-09 — Fast Watch-Page Duration Extraction with `yt-dlp` Fallback
- **Context:** YouTube's free Atom RSS feeds omit video duration, which is required for accurate EPG end times and daypart duration filtering.
- **Why:** Fetching the watch page HTML for `lengthSeconds` takes ~200ms without spawning a subprocess per video; if missing, FlowTube falls back to `yt-dlp --dump-json`.
- **Trade-offs / Gotchas:** YouTube HTML structure can change; keeping `yt-dlp` as fallback ensures resilience.
