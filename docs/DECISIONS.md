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

## 2026-12-10 — Plex Post-Prime-Time Integration & NVIDIA NVENC (Quadro P1000)
- **Context:** Plex is already running on `tower` with a Quadro P1000 GPU (driver 580.159.04, `nvidia` Docker runtime).
- **Why:** Added `plex_library_genre` and `plex_playlist` post-prime-time sources (`src/services/plex.ts`) using direct original-file Plex streams (`Media[0].Part[0].key` + `X-Plex-Token`) to avoid double-transcoding. Enabled `runtime: nvidia` in `docker-compose.yml` and added startup NVENC/VAAPI probing in `src/services/streamer.ts` (`h264_nvenc` encoding with software decode for full AV1/VP9/H.264/HEVC compatibility on Pascal, plus automatic CPU fallback on quick encode failure).
- **Trade-offs / Gotchas:** Software decode + NVENC encode avoids Pascal GP107 AV1/10-bit decode limitations while offloading ~90% of CPU work to the P1000.


## 2026-12-11 — Background `yt-dlp` URL Pre-Resolution & `mpegts.js` Built-In Surf Player
- **Context:** Cold channel zapping took ~3–5s (dominated by cold `yt-dlp` resolution + 2s GOP wait), and Plex Live TV lacks true `Ch+`/`Ch-` surfing.
- **Why:** Caching resolved YouTube URLs in-memory (4h TTL, concurrency-2 background warmer + `Ch-1`/`Ch+1` adjacent pre-warm on tune-in) eliminates `yt-dlp` latency on zaps with zero idle GPU cost. Pairing this with `mpegts.js` in `/watch` lets any browser/tablet/HTPC play the exact same `/stream/:channelId` MPEG-TS fan-out stream used by IPTV apps (TiviMate/UHF) and Plex/Jellyfin without maintaining a second HLS pipeline.
- **Trade-offs / Gotchas:** `mpegts.js` requires MSE support (Chrome, Edge, Firefox, Safari 17+) and adds ~200 KB to the frontend bundle.
