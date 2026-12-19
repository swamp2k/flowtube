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


## 2026-12-12 — Use `@getpaseo/client` with `background: true` Instead of `@getpaseo/cli` for Paseo LLM Calls
- **Context:** FlowTube's clickbait title rewriter invoked `paseo workspace create --background` followed by `paseo run --workspace <id>` via `@getpaseo/cli`. Even inside a background workspace, agents created via `paseo run` have `agent.background = false`, which caused Paseo to fire "Agent finished" mobile/desktop push notifications on every YouTube ingest batch.
- **Why:** `@getpaseo/client`'s `client.agents.create({ ..., background: true })` creates a true Paseo background agent (and inherits `background: true` on its workspace), which Paseo guarantees is hidden from default lists, tabs, sidebar status, and raises **no notifications**. It also eliminates 4–5 CLI subprocess spawns per LLM call and removes `@getpaseo/cli` from the Docker image.
- **Trade-offs/Gotchas:** `@getpaseo/client` requires `config.provider` in `"provider/model"` format (not bare `"antigravity"`), so `resolvePaseoProviderModel()` queries `client.providers.listModels()` to pick the default model when no `/` is present. Requires a Paseo daemon supporting `features.backgroundAgents` (v0.16+; currently running v0.21.0).


## 2026-12-12 — In-Process 188-Byte MPEG-TS Continuity Normalizer (`TsContinuityNormalizer`)
- **Context:** When a YouTube video finished in the `/watch` web player (`mpegts.js`), the backend spawned a new `ffmpeg` child process for the 5-second ident bumper and next video. Each new `ffmpeg` process reset MPEG-TS `PCR`, `PTS`, `DTS`, and `continuity_counter` back to `0`. `mpegts.js`'s `MP4Remuxer` does not treat backwards PTS resets (<13h wrap threshold) as discontinuities: `_remuxAudio` dropped all audio frames due to negative `dtsCorrection` and `_remuxVideo` emitted a negative (wrapped `uint32`, ~49-day) sample duration on the boundary frame, freezing MSE `<video>` playback at the end of the first video.
- **Why:** Rewriting 188-byte MPEG-TS packets in-process (`src/services/tsNormalizer.ts`) per `ChannelStreamSession` guarantees a single strictly monotonic 33-bit 90kHz timeline (`PCR`/`OPCR`/`PTS`/`DTS` shifted by `maxEmittedTs + 100ms` on each new segment while preserving intra-segment A/V lip sync) and continuous per-PID 4-bit `continuity_counter`s without adding a second persistent transcoding `ffmpeg` process or extra latency. Pinning `-profile:v main` and `-mpegts_start_pid 0x0100` ensures uniform codec/PID layout across programs, bumpers, and slates.
- **Trade-offs / Gotchas:** Assumes all concatenated segments share the same resolution, codec profile, and audio sample rate (already enforced by `buildCommonEncodeOutputArgs()`). Also paired with a client-side stall/end auto-reconnect watchdog in `WatchView.tsx` for belt-and-suspenders resilience.


## 2026-12-13 — Per-Channel Show Bible Isolation (`channel_video_filters`) & `playlist:<PL...>` Source Keys
- **Context:** Multiple TV channels can share the same `youtube_sources` creator (e.g., an everything-tech channel and a strict workbench-only channel), and Scout Mode often needs to subscribe to a creator's specific trip/topic playlist instead of their whole channel feed.
- **Why:** Storing Show Bible decisions in a per-channel join table (`channel_video_filters(tv_channel_id, yt_video_id)`) leaves global `videos.bouncer_status` intact so rejecting a gear review on Channel A never blocks it on Channel B. Encoding playlist subscriptions as `yt_channel_id = 'playlist:<PL...>'` (`source_type = 'playlist'`) preserves the existing `UNIQUE` constraint on `youtube_sources` and lets both a creator's full channel and one or more targeted playlists coexist cleanly as independent feeds.
- **Trade-offs / Gotchas:** When `ChannelStreamSession` or `/api/epg/guide` attributes a YouTube slot back to a creator via `videos.youtube_source_id -> youtube_sources.name`, playlist sources display their curated source name (e.g. `Creator — Trip Playlist`), which clearly communicates both creator and series.


## 2026-12-13 — Tempo-Aware RSS Polling & Draft-Only Async Channel Scouting
- **Context:** Scouting new channels requires multi-step YouTube HTML/RSS scraping and two LLM passes, which would exceed synchronous HTTP timeouts, while `news_desk` event channels need fresh highlights faster than `evergreen` hobby channels without hammering YouTube from a residential IP.
- **Why:** `POST /api/director/scout` starts an in-memory tracked background job (`202 Accepted`) that enforces a strict per-run request cap + 400–800ms jitter and saves a `pending` `scout_channel` draft in `director_drafts` applied additively via `applyScoutChannelDraft()`. In `src/index.ts`, scheduled hourly ticks pass `{ respectTempoCadence: true }` to `pollAllSources()` so `news_desk` / `hourly` feeds poll every hour while `evergreen`-only feeds back off to 6 hours.
- **Trade-offs / Gotchas:** In-memory `scoutJobs` state does not survive a server restart while mid-flight, though completed drafts persist in SQLite `director_drafts`.


## 2026-12-20 — Public-Tracker-Only Isolation via Unmonitored Add + Fail-Closed `/api/v3/release` Grab
- **Context:** Sonarr and Radarr on `tower` share high-priority private trackers (`Superbits` priority 10, `IPTorrents` priority 20) alongside public indexers (`The Pirate Bay` priority 50). Using native Sonarr/Radarr Indexer Tags to restrict FlowTube shows to public trackers would require tagging every personal series/movie in Sonarr/Radarr with a `private` tag, because untagged indexers in Sonarr are queried globally.
- **Why:** By registering FlowTube acquisitions in Sonarr/Radarr strictly **Unmonitored** (`monitored: false`, `monitor: 'none'`, `searchForMissingEpisodes: false` / `searchForMovie: false`) and performing interactive release searches (`GET /api/v3/release`) filtered against a fail-closed `sonarr_allowed_indexer_ids` / `radarr_allowed_indexer_ids` whitelist before calling `POST /api/v3/release`, FlowTube guarantees 0% private-tracker grabs or RSS matches without altering the user's personal Sonarr/Radarr/Overseerr/Boxarr setup.
- **Trade-offs / Gotchas:** Because unmonitored items receive an `"Episode/Movie is not monitored"` rejection string in `/api/v3/release`, `isAcceptablePublicRelease()` ignores *only* `/not monitored/i` rejections while still honoring quality, language, blocklist, and size rejections. TV seasons also require either a full Season Pack (`fullSeason === true`) or 100% episode coverage before grabbing so partial seasons are never downloaded.
