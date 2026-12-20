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
- **Deployment Verified:**
  - Deployed to `tower` (`192.168.50.50:8484`) from `/mnt/user/appdata/flowtube-src` with SQLite persisted at `/mnt/user/appdata/flowtube/flowtube.db`.
  - Container status: `healthy`; verified `yt-dlp 2026.12.06`, `ffmpeg 5.1.9`, `/api/health`, `/discover.json`, `/lineup_status.json`, and Web UI `/`.
  - Local Vitest suite: 3 files, 9/9 passed.

## 2026-12-10 — Plex Post-Prime-Time & NVIDIA P1000 HW Acceleration
- **Agent:** Gemini 4 Neon (Medium)
- **Summary of changes:**
  - Added Plex Media Server integration (`src/services/plex.ts`, `/api/plex/{test,libraries,genres,playlists}`), supporting `plex_library_genre` and `plex_playlist` post-prime-time sources with movie overrun protection and direct original-file streaming.
  - Added GPU hardware acceleration (`src/services/streamer.ts`, `hw_accel` setting `auto|nvenc|vaapi|cpu`, startup `ffmpeg` NVENC/VAAPI probe, `h264_nvenc` / `h264_vaapi` encoder pipelines, automatic CPU fallback on quick hardware failure).
  - Updated `docker-compose.yml` to enable `runtime: nvidia`, `NVIDIA_VISIBLE_DEVICES=all`, and `NVIDIA_DRIVER_CAPABILITIES=compute,video,utility` for the Quadro P1000 on `tower`.
  - Updated Web UI (`SettingsView`, `ChannelsView`, `StatusView`) with Plex server config, HW encoder mode selector, Plex post-prime-time pickers, and live GPU badge.

## 2026-12-10 — Practical Subscription Import (Search, Quick-Grab, Smart URLs) & Remove OPML
- **Agent:** Gemini 4 Neon (Medium)
- **Summary of changes:**
  - Added zero-API-key YouTube channel search (`GET /api/sources/search`, `POST /api/sources`) and EU consent bypass header (`CONSENT=YES+cb`, non-personal).
  - Added 10-second browser Quick-Grab script + JSON bulk importer (`mode: 'json'`) for `youtube.com/feed/channels`.
  - Upgraded Smart URL Paste to automatically extract creator channels from YouTube video URLs (`watch?v=`, `youtu.be/`, `/shorts/`, `/live/`), `@handles`, channel URLs, and `UC...` IDs.
  - Removed OPML import from backend and UI.

## 2026-12-10 — Milestone 1: Ingest Hygiene, Channel Rules & Watch-Time Logging
- **Agent:** Gemini 4 Neon (Medium)
- **Summary of changes:**
  - Extended SQLite schema (`src/db/schema.sql`) and added idempotent `ALTER TABLE` migrations (`PRAGMA table_info`) in `src/db/index.ts`.
  - Kept `videos.title` as the immutable original YouTube title and added nullable `epg_title` (`COALESCE(NULLIF(epg_title, ''), title)` fallback), channel rules (`rewrite_titles`, `loop_pool`, `repeat_cooldown_hours`, `broadcast_start_hour`, `broadcast_end_hour` with overnight wrap-around), subscription hygiene metrics (`uploads_per_month`, `avg_duration_sec`, `last_upload_at`, `is_dormant`), and `tune_events` table.
  - Added YouTube Shorts filtering at ingest (`isYoutubeShort` via HTTP `HEAD` 200 vs 303 on `/shorts/<id>` with duration fallback) and 7-day poll backoff for dormant (>180d) subscriptions (`src/services/youtube.ts`).
  - Updated scheduler (`src/services/scheduler.ts`) for `epg_title -> original_title` fallback, broadcast windows, and `loop_pool` + `repeat_cooldown_hours` enforcement.
  - Added `recordTuneEvent` on lazy-tune viewer disconnect in `src/services/streamer.ts` (flagging <15s channel-surf flips).
  - Added `tests/milestone1.test.ts` covering all Milestone 1 verification criteria.

## 2026-12-10 — Milestone 2: Per-Channel AI Clickbait Title Rewriter
- **Agent:** Gemini 4 Neon (High)
- **Summary of changes:**
  - Added fail-safe zero-dependency LLM JSON client (`src/services/llm.ts`) supporting OpenAI-compatible (OpenAI/OpenRouter/Ollama), Anthropic, Gemini, and `disabled`, with settings + env fallbacks (`LLM_PROVIDER`, `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL`).
  - Added batched per-channel clickbait title rewriter (`src/services/titleRewriter.ts`) targeting only channels with `rewrite_titles = 1`, writing exclusively to `videos.epg_title` (never mutating `videos.title`), and failing safely to `NULL` so XMLTV falls back cleanly.
  - Hooked batched title rewriting into RSS ingest (`pollAllSources` & `POST /api/sources/:id/poll`) plus manual `POST /api/titles/rewrite`.
  - Exposed per-channel `rewrite_titles` toggle (plus `loop_pool`, `repeat_cooldown_hours`, broadcast window) in `web/src/components/ChannelsView.tsx` and AI Provider settings in `web/src/components/SettingsView.tsx`.
  - Added `tests/milestone2.test.ts` covering 5 rewritten vs 2 untouched titles, ingest-time batching, and disabled/error graceful fallback.

## 2026-12-10 — Part A Review Fixes & Milestone 3: AI TV Director (Draft & Review)
- **Agent:** Gemini 4 Neon (High)
- **Summary of changes:**
  - **Part A fixes:** Gated `epg_title` behind `channel.rewrite_titles` in `src/services/scheduler.ts`; added configurable `maxTokens` in `src/services/llm.ts`; short-circuited `isYoutubeShort` for `durationSec > 180` and computed source hygiene strictly from playable `videos` rows in `src/services/youtube.ts`; snapshotted/cleared `viewers` before `end()` in `src/services/streamer.ts` to prevent double `tune_events`; fixed `LLM_PROVIDER` & provider-specific API key env fallbacks in `src/services/settings.ts`; removed hardcoded `/tmp` write from `tests/milestone2.test.ts`.
  - **Milestone 3:** Added `director_drafts` table (`src/db/schema.sql`, `src/db/index.ts`); built subscription enrichment, 1990s cable-director prompt, strict JSON sanitizer, draft storage, transactional apply, and discard in `src/services/director.ts`; exposed `/api/director/{propose,drafts,drafts/:id/apply,drafts/:id/discard}` in `src/routes/api.ts`; built editable `DirectorPanel` UI in `web/src/components/DirectorPanel.tsx` wired into `ChannelsView.tsx`.
  - Added `tests/milestone3.test.ts` verifying all Part A fixes and Milestone 3 draft/review/apply/discard invariants.

## 2026-12-10 — Milestone 4: 14-Day Director Ratings Memo via Discord Webhook
- **Agent:** Gemini 4 Neon (High)
- **Summary of changes:**
  - Added `director_review_enabled`, `discord_webhook_url`, `flowtube_public_url`, and `director_last_review_at` settings (`src/db/schema.sql`, `src/services/settings.ts`) with `DISCORD_WEBHOOK_URL` and `FLOWTUBE_PUBLIC_URL` env fallbacks.
  - Built 14-day viewing & upload-starvation aggregator (`aggregateRatingsStats`), Director Ratings Memo LLM prompt, plain HTTP Discord webhook sender (`sendDiscordWebhook`), and persistent 14-day due check (`isRatingsReviewDue`) in `src/services/ratingsReview.ts`.
  - Exposed `POST /api/director/review` in `src/routes/api.ts` and wired an hourly persistent 14-day check in `src/index.ts`.
  - Added Settings UI section (enable toggle, Discord Webhook URL, FlowTube Public URL, **"Run Director Review Now"** button) in `web/src/components/SettingsView.tsx` and query-param deep-linking (`/?tab=channels&director=1&draft=<id>`) in `App.tsx` + `DirectorPanel.tsx`.
  - Added `tests/milestone4.test.ts` verifying 14-day aggregation (<15s flip exclusion + skip ranking + upload starvation), Discord webhook POST payload, pending `ratings_review` draft creation without modifying live M3U/XMLTV, and 14-day schedule gating.

## 2026-12-10 — Post-M4 Review Fixes & Sweeps Week Awards
- **Agent:** Gemini 4 Neon (Medium)
- **Summary of changes:**
  - Refactored `applyDirectorDraft()` (`src/services/director.ts`) to upsert `tv_channels` in place by `channel_number`, preserving `id`, `dayparts`, Plex/Jellyfin post-prime-time config, and `tune_events` for retained channels while deleting only dropped channels.
  - Extended `ChannelRatingsStat` (`src/services/ratingsReview.ts`) with live channel config flags (`rewrite_titles`, `loop_pool`, `repeat_cooldown_hours`, `broadcast_start_hour`, `broadcast_end_hour`) and updated the Director Ratings prompt to preserve them unless intentionally changed.
  - Hardened `director_last_review_at` scheduling: enabling `director_review_enabled` for the first time seeds `director_last_review_at` (`src/services/settings.ts`), and failed Discord webhook deliveries no longer advance `director_last_review_at` so the next hourly tick retries.
  - Added deterministic **Sweeps Week Awards** (`Couch Potato` / `Late-Night MVP` and `Remote-Control Hot Potato`) computed from 14-day `tune_events` and rendered in the Discord embed (`🏆 Sweeps Week Awards`) when qualifying data exists.
  - Expanded `tests/milestone3.test.ts` and `tests/milestone4.test.ts` to cover all four changes.

## 2026-12-10 — Broadcast Normalization, SMPTE Bars, 5s Ident Bumper & Webhook Retry Backoff
- **Agent:** Gemini 4 Neon (Medium)
- **Summary of changes:**
  - Standardized all MPEG-TS segments (`src/services/streamer.ts`) to uniform `1280x720@30fps` (`SAR 1:1`, `-r 30`, `-g 60`, `-fflags +genpts`, `AAC 128k 48kHz stereo`) with a single combined `-vf` per encoder mode (NVENC/VAAPI/CPU) and `-af dynaudnorm=f=150:g=15` on real program streams only.
  - Replaced dark standby/off-air slates with `smptehdbars` + silent audio and fail-safe `drawtext` overlay (`escapeDrawtext` + `resolveFontPath`).
  - Added 5-second retro cable station ident bumper (`buildBumperFfmpegArgs`) played between consecutive program segments while pre-resolving the next slot's stream URL in parallel (no bumper on initial tune-in, no bumper→bumper chaining, zero-drift wall-clock seek recalculation).
  - Fixed Discord webhook retry loop (`src/services/ratingsReview.ts`, `src/services/settings.ts`, `src/db/schema.sql`, `src/index.ts`): added `director_last_attempt_at` with 6-hour `RETRY_BACKOFF_MS` and scheduled retry reuse of recent (<24h) pending `ratings_review` drafts without re-calling the LLM.
  - Added `fonts-dejavu-core` and `TZ=Europe/Copenhagen` default to `Dockerfile`.
  - Expanded `tests/endpoints.test.ts` and `tests/milestone4.test.ts` to verify all broadcast normalization, bumper, SMPTE, and 6h retry-reuse invariants.

## 2026-12-10 — Native Paseo LLM Provider (Alongside API Key Providers)
- **Agent:** Gemini 4 Neon (High)
- **Summary of changes:**
  - Added `'paseo'` as a first-class option on `LlmProvider` (`src/services/settings.ts`, `src/services/llm.ts`) while keeping `openai`, `anthropic`, `gemini`, and `disabled` completely intact.
  - Implemented `callPaseoLlmJson` & `testPaseoConnection` using `@getpaseo/cli` against the configured Paseo daemon host (`llm_base_url` / `PASEO_HOST`): runs ephemeral turns inside a hidden `--background` workspace, reads the final `assistant_message` via `paseo logs --json`, parses JSON cleanly, and deletes the agent + archives the background workspace in `finally`.
  - Exposed `POST /api/llm/paseo/test`, updated `SettingsView.tsx` with Paseo host/model fields + Test Paseo Connection button, and installed `@getpaseo/cli` in `Dockerfile`.
  - Added unit tests in `tests/milestone3.test.ts` verifying Paseo invocation, JSON extraction, and cleanup.

## 2026-12-10 — Native 720p yt-dlp Selection & CUDA NVDEC Hardware Decoding
- **Agent:** Gemini 4 Neon (High)
- **Summary of changes:**
  - Updated `defaultResolveYoutubeUrl()` (`src/services/streamer.ts`) to prefer native 720p H.264/VP9 streams (`height<=720`, avoiding AV1 where possible) to match our 720p30 broadcast spec without CPU downscaling.
  - Enabled CUDA NVDEC (`-hwaccel cuda`) on real program video inputs when `hwAccel === 'nvenc'`, with a two-stage automatic fallback (`NVDEC+NVENC` → `SW decode+NVENC` → `CPU libx264`).

## 2026-12-11 — Configurable YouTube Stream Quality (`480p` / `720p` / `1080p` / `1440p` / `4k`)
- **Agent:** Antigravity
- **Summary of changes:**
  - Added `yt_stream_quality` (`'480p' | '720p' | '1080p' | '1440p' | '4k'`, default `'720p'`) to `src/db/schema.sql`, `src/services/settings.ts`, and `web/src/types.ts`.
  - Added `getStreamQualitySpec()` and `buildYoutubeFormatSelector()` in `src/services/streamer.ts` so `yt-dlp` source selection (preferring H.264/VP9 over AV1 for Pascal NVDEC) and `ffmpeg` broadcast output (programs, slates, and station ident bumpers) stay matched to the selected resolution and bitrate (`480p` 1.5 Mbps, `720p` 3.5 Mbps, `1080p` 6.0 Mbps, `1440p` 10 Mbps, `4k` 16 Mbps).
  - Exposed the **YouTube Stream Quality** selector in `web/src/components/SettingsView.tsx` alongside Hardware Transcoding.
  - Added tests in `tests/endpoints.test.ts`.
- **Gotchas/Decisions:** Keeping `yt-dlp` format preference and `ffmpeg` output dimensions coupled ensures selecting `1080p` actually delivers 1080p MPEG-TS to Plex without silently downscaling back to 720p, and changing the setting takes effect on the next segment or tune-in with zero container restart.

## 2026-12-11 — Auto-Generated 2:3 TV Posters & Channel Logos for Plex/Jellyfin EPG
- **Agent:** Antigravity
- **Summary of changes:**
  - Added `src/services/posters.ts` (`PosterService`) using `ffmpeg` + `DejaVuSans-Bold.ttf` with disk caching (`<cacheDir>/art`, LRU cap 600) and in-flight deduplication:
    - `GET /art/channel/:channelId.png`: 400×240 color-coded broadcast channel logo badges for Guide sidebars.
    - `GET /art/poster/:channelId/youtube/:videoId.jpg`: 600×900 (2:3) portrait TV posters compositing a blurred color-matched full-bleed backdrop, uncropped 16:9 hero thumbnail (fetching `maxresdefault.jpg` first and stripping 4:3 black bars on fallbacks), channel header badge, and wrapped EPG title + creator footer.
    - `GET /art/poster/:channelId/off_air|maintenance/slate.jpg`: 600×900 (2:3) retro SMPTE color-bar posters so off-air/maintenance slots never appear as blank black boxes in Plex.
  - Updated `src/services/epg.ts` (`generateXmltv`, `generateM3u`) and `src/routes/tuner.ts` to emit these URLs automatically while preserving user-supplied `logo_url` and native Plex/Jellyfin movie posters.
  - Added unit tests in `tests/endpoints.test.ts`.

## 2026-12-11 — Channel Logo Image Upload (Persistent `/data/logos`)
- **Agent:** Antigravity
- **Summary of changes:**
  - Added `POST /api/channels/:id/logo` (multipart upload for PNG/JPG/WebP/GIF/SVG up to 2 MB) and `DELETE /api/channels/:id/logo` (revert to auto-generated badge) in `src/routes/api.ts`.
  - Stored uploaded logos persistently alongside the SQLite DB (`/data/logos` in Docker) and served them at `GET /art/uploads/:filename` in `src/routes/tuner.ts`.
  - Updated `src/services/epg.ts` to resolve relative `/art/uploads/...` paths against `baseUrl` in both M3U and XMLTV.
  - Updated `web/src/components/ChannelsView.tsx` with a live logo preview thumbnail, **Upload Image** button, **Reset to Auto** button, and kept the external URL input.
  - Added end-to-end upload/serve/XMLTV/reset test in `tests/endpoints.test.ts`.

## 2026-12-11 — GHCR Auto-Publish Workflow & Unraid Update Tracking
- **Agent:** Antigravity
- **Summary of changes:**
  - Added `.github/workflows/docker-publish.yml` to run typecheck + Vitest and automatically build & push `ghcr.io/swamp2k/flowtube:latest` (plus `sha-*` and semver tags) on every push to `main`.
  - Added OCI + Unraid WebUI labels to `Dockerfile` and switched `docker-compose.yml` from local `build: .` to `image: ghcr.io/swamp2k/flowtube:latest` so Unraid's Docker page automatically detects updates ("up-to-date" / "apply update").


## 2026-12-11 — "Cable Flow" Upgrade: Fast-Zap Backend, 35+ Channel Dial, 24/7 Plex/Jellyfin/Live Modes & `/watch` Surf Player
- **Agent:** Antigravity
- **Summary of changes:**
  - **Fast-Zap Backend (`src/services/streamer.ts`, `src/config.ts`, `src/index.ts`, `src/services/posters.ts`):**
    - Added `YoutubeUrlCache` (4h TTL for VOD, 20m for live, in-flight deduplication) and background pre-warmer (`startBackgroundPrewarmer`, concurrency 2) plus automatic `prewarmAdjacentChannels(Ch-1, Ch+1)` on viewer tune-in and `POST /api/stream/:channelId/prewarm`.
    - Tightened `ffmpeg` startup latency: lowered GOP from `-g 60` → `-g 30` (1s keyframes), added `-probesize 500000 -analyzeduration 500000` and `-muxpreload 0`.
    - Raised default `TUNER_COUNT` from `8` → `16` and `PosterService` LRU cache from `600` → `2500`.
  - **Legacy Shorts Pruner (`src/services/youtube.ts`, `src/routes/api.ts`, `web/src/components/SourcesView.tsx`):**
    - Added `pruneLegacyShorts()` and `POST /api/sources/prune-shorts` + **Prune Legacy Shorts** button in Subscriptions view to remove pre-filter Shorts (`<=65s` or `#Shorts`) and refresh future EPG slots.
  - **24/7 Plex/Jellyfin & Live YouTube Channels (`src/db/schema.sql`, `src/db/index.ts`, `src/services/{plex,jellyfin,scheduler,streamer,epg}.ts`, `web/src/components/ChannelsView.tsx`):**
    - Added `channel_mode` (`'youtube' | 'plex_247' | 'jellyfin_247' | 'youtube_live'`) and `channel_mode_config` to `tv_channels` and `'youtube_live'` to `schedule_slots.item_type`.
    - Extended Plex & Jellyfin fetchers to support TV Show Episodes (formatted as `Show S01E02 — Title`) and larger 24/7 pools (up to 100 items).
    - Added 24/7 `youtube_live` scheduling (2h guide blocks) and live-safe `ffmpeg` args (skips `-ss`, `-t`, and bumpers).
  - **AI TV Director Expansion (`src/services/director.ts`, `src/routes/api.ts`, `web/src/components/DirectorPanel.tsx`):**
    - Added configurable `targetChannels` (8–50, default 35 for 150+ subs), bumped `maxTokens` to `16384` and timeout to `90s`, unpacked `#999 Public Access` into tighter micro-vibe networks, and preserved non-YouTube 24/7 channels untouched during `applyDirectorDraft()`.
  - **Built-in `/watch` Couch & Surf Player (`web/src/components/WatchView.tsx`, `web/src/App.tsx`, `src/routes/api.ts`):**
    - Added `GET /api/epg/guide` and `mpegts.js` fullscreen browser player with `↑/↓` zapping, `0–9` direct channel entry, `L` last-channel recall, `G` transparent cable mini-guide, retro OSD banner, touch swipe support, and adjacent-channel pre-warming.
  - Added `tests/cable_flow.test.ts` covering all new functionality.

## 2026-12-12 — Fix Jellyfin M3U 100-Second Tune-In Delay (`HEAD /stream/:channelId`)
- **Agent:** Antigravity
- **Summary of changes:**
  - Added an explicit `HEAD /stream/:channelId` route and set `{ exposeHeadRoute: false }` on `GET /stream/:channelId` in `src/routes/tuner.ts`.
  - `HEAD /stream/:channelId` now returns `200 OK` immediately with `Content-Type: video/mp2t` and an empty body (and fires `streamer.prewarmChannel(channel.id)` in the background) instead of hijacking the socket and streaming MPEG-TS forever.
  - Added regression assertions in `tests/endpoints.test.ts`.
- **Gotchas/Decisions:**
  - Jellyfin's `M3UTunerHost` sends `HEAD /stream/:channelId` before tuning when `AllowStreamSharing` is enabled. Previously Fastify routed `HEAD` into the hijacked `GET` handler, leaving headers buffered until Jellyfin's 100-second `HttpClient` timeout expired (`HEAD request to check MIME type failed, shared stream disabled`) while also spawning a wasted `ffmpeg` session for 100s.


## 2026-12-12 — Xtream Codes API Compatibility (Xbox / Smart TV / IPTV Apps)
- **Agent:** Antigravity
- **Summary of changes:**
  - Added `src/services/xtream.ts` and registered Xtream Codes endpoints in `src/routes/tuner.ts`: `GET/POST /player_api.php` (auth handshake, `get_live_categories`, `get_live_streams`, `get_short_epg`, `get_simple_data_table`, plus empty VOD/Series stubs), `GET /xmltv.php`, `GET /get.php`, and `HEAD/GET /live/:username/:password/:streamId.ts`.
  - Added `xtream_username` (default `'flowtube'`) and `xtream_password` (default `'flowtube'`, zero length/complexity restrictions; blank accepts any password on LAN) to `src/db/schema.sql`, `src/services/settings.ts`, `web/src/types.ts`, and `web/src/components/SettingsView.tsx`.
  - Added Xtream Codes API tests in `tests/cable_flow.test.ts`.


## 2026-12-12 — Mute Paseo Push Notifications for Background LLM Runs (`@getpaseo/client`)
- **Agent:** Gemini 4 Neon (Medium)
- **Summary of changes:**
  - Replaced `@getpaseo/cli` subprocess calls in `src/services/llm.ts` with `@getpaseo/client` WebSocket SDK (`createPaseoClient`, `normalizePaseoWsUrl`, `resolvePaseoProviderModel`).
  - Created ephemeral FlowTube LLM agents with `background: true` (`client.agents.create({ ..., background: true })`), which hides them from tabs/lists and suppresses Paseo's "Agent finished" mobile/desktop push notifications.
  - Added automatic default-model resolution when `llm_model` is a bare provider name (e.g. `antigravity`), kept `thinkingOptionId: 'low'` for Antigravity, and archived both agent and auto-created background workspace in `finally`.
  - Removed global `npm install -g @getpaseo/cli` from `Dockerfile` and updated unit tests in `tests/milestone3.test.ts`.
- **Gotchas / Decisions:**
  - Previously, `paseo workspace create --background` hid the workspace from UI discovery, but `paseo run` created a normal agent (`background: false`) inside it — causing Paseo to send an "Agent finished" push notification on every YouTube title-rewrite batch. Using `@getpaseo/client` with `background: true` creates a true background agent with zero push notifications.
- **Next steps:**
  - Push to `main` (or rebuild/update the Docker container on `tower`) so the live FlowTube instance stops sending Paseo notifications.


## 2026-12-12 — Fix Web Player Auto-Muting on Channel Switch (`WatchView.tsx`)
- **Agent:** Gemini 4 Neon (Medium)
- **Summary of changes:**
  - Fixed `WatchView.tsx` (`web/src/components/WatchView.tsx`) so switching channels no longer falsely triggers the muted-autoplay fallback:
    - Added a `cancelled` flag to the channel player `useEffect` so stale `video.play()` rejections (and `playing`/`ERROR` callbacks) from the previous channel's teardown are ignored.
    - Narrowed the muted-autoplay fallback to only run on `NotAllowedError` instead of catching all errors (such as `AbortError` when `player.pause()`/`detachMediaElement()` interrupts a pending `play()`).
    - Separated explicit user mute preference (`userMutedRef`) from temporary browser autoplay fallback (`needsUnmuteHint`), so zapping after an initial autoplay block restores sound automatically while explicit mutes persist across channels.
    - Removed the redundant `autoPlay` attribute from `<video>` so `startPlayback()` is the single playback initiator.
- **Gotchas / Decisions:**
  - Previously, tearing down an `mpegts.js` player during channel switch rejected any pending `video.play()` promise with `AbortError`, and the blanket `catch` block muted the `<video>` element and flipped `muted` state to `true`.
- **Next steps:**
  - Commit and push / rebuild Docker image so the live instance picks up the updated web bundle.


## 2026-12-12 — Relax `mpegts.js` Live Buffer Settings for Smooth Xbox Edge Playback
- **Agent:** Gemini 4 Neon (Medium)
- **Summary of changes:**
  - Updated `mpegts.createPlayer` options in `web/src/components/WatchView.tsx`: enabled `enableStashBuffer: true` (`stashInitialSize: 512 * 1024`), raised `liveBufferLatencyMaxLatency` from `1.5s` → `6.0s`, raised `liveBufferLatencyMinRemain` from `0.3s` → `2.0s`, set `liveSync: false`, and explicitly enabled `autoCleanupSourceBuffer: true`.
- **Gotchas / Decisions:**
  - Server logs confirmed FlowTube's NVENC+CUDA 1080p stream ran cleanly with 0 errors during choppy Xbox Edge playback. Leaving only `0.3s` of remaining buffer (less than one 1s GOP keyframe) with stash buffering disabled caused constrained browsers like Xbox Edge to repeatedly underrun, stall, and get seek-chased back into underrun.


## 2026-12-12 — Seamless Multi-Video Playback Continuity & Web Gamepad Controller Support
- **Agent:** Antigravity
- **Summary of changes:**
  - **Fix playback stopping at video end (`src/services/tsNormalizer.ts`, `src/services/streamer.ts`):**
    - Built `TsContinuityNormalizer` to rewrite concatenated `ffmpeg` 188-byte MPEG-TS streams into a single strictly monotonic 33-bit 90kHz timeline (`PCR`/`OPCR`/`PTS`/`DTS` shifted smoothly across segment cuts with a 100ms cushion and continuous 4-bit `continuity_counter` per PID) so `mpegts.js` / browser MSE plays seamlessly across Video → 5s Ident Bumper → Next Video transitions.
    - Pinned `-profile:v main` and `-mpegts_start_pid 0x0100` across NVENC/VAAPI/CPU encodes so H.264 profile and PID layout stay identical across all segments.
    - Fixed cached-URL failure loop in `ChannelStreamSession`: invalidates stale `YoutubeUrlCache` entries after quick CPU failures, falls back to a 15s standby slate after 2 consecutive failures on the same slot, and logs the tail of `ffmpeg` stderr so real HTTP/codec errors aren't truncated behind long URLs.
  - **Resilient Web Player & Live EPG Refresh (`web/src/components/WatchView.tsx`):**
    - Added automatic reconnect on `ended`, `LOADING_COMPLETE`, and `ERROR`, plus a stall watchdog that nudges past small MSE buffer gaps and reconnects cleanly if stalled for >8.5s.
    - Triggered immediate EPG guide refresh when the active slot's `end_time` elapses so the OSD/Up Next updates promptly.
  - **Controller Detection & Full Gamepad Support (`web/src/hooks/useGamepad.ts`, `web/src/components/WatchView.tsx`, `web/src/App.tsx`):**
    - Implemented `useGamepad` using the HTML5 Gamepad API (`gamepadconnected`/`gamepaddisconnected` + `requestAnimationFrame` polling) with automatic Xbox / PlayStation / Nintendo / Generic controller detection, analog stick hysteresis, edge-triggered buttons, and smooth auto-repeat.
    - Added live TV controller bindings (`D-Pad ↑/↓` or `LB/RB` zap, `D-Pad ←/→` volume HUD, `Y`/`Menu` Cable Guide, `X` Last Channel, `A` OSD / unmute, `B` dismiss, `View`/`L3` mute, `RT` fullscreen), full Guide navigation (including `LB/RB` 5-channel page jump and a controller-reachable "Exit to Admin" row), connection toast, dynamic controller button prompts, and Xbox Edge duplicate-key suppression.
    - Added controller detection badge + `LB/RB` tab switching and `Menu/Y` Watch TV shortcut in `App.tsx`.
  - Added unit tests in `tests/ts_normalizer.test.ts` (all 51/51 tests passing, typecheck & production build green).
- **Gotchas / Decisions:**
  - Server logs on `tower` confirmed the backend already advanced from Video 1 → 5s Bumper → Video 2; the freeze was caused by `ffmpeg` resetting PTS/DTS to `0` on each segment, which caused `mpegts.js`'s `MP4Remuxer` to drop audio frames and emit a wrapped negative video sample duration.
- **Next steps:**
  - Commit and push to `main` (or rebuild/redeploy the Docker container on `tower`) so the live instance picks up both fixes.


## 2026-12-13 — Phase 1: AI Director "Scout a Channel" + Show Bible Filtering + Channel Tempo + Tune-In Creator Banner
- **Agent:** Gemini 4 Neon (Medium)
- **Summary of changes:**
  - **Schema & Migrations (`src/db/schema.sql`, `src/db/index.ts`, `src/services/settings.ts`):**
    - Added `youtube_sources.{source_type, poll_priority}` (`'channel' | 'playlist'`, `'normal' | 'hourly'`), `tv_channels.{show_bible, channel_tempo, max_video_age_hours, expires_at, scout_topic, overnight_scout_enabled}`, `channel_video_filters` table (`PRIMARY KEY (tv_channel_id, yt_video_id)`), `'scout_channel'` draft kind in `director_drafts`, `tune_events.{yt_video_id, youtube_source_id}` attribution groundwork in `src/services/streamer.ts`, and `overnight_scout_last_run_at` setting.
  - **Zero-API Discovery & Playlist RSS (`src/services/youtube.ts`):**
    - Added `searchYoutubeVideos` (supporting `recency` / `sp` filters and excluding Shorts), `fetchChannelPlaylists` (parsing both `gridPlaylistRenderer` and modern `lockupViewModel`), `fetchRecentRssTitles`, `sleepJitter`, and `source_type = 'playlist'` RSS polling (`?playlist_id=<PL...>`) with Shorts filtering and hygiene metrics preserved.
    - Updated `pollAllSources` with optional `respectTempoCadence` (evergreen sources poll at 6h cadence while `news_desk`/`hourly` sources poll every 60m tick) and automatic `evaluatePendingChannelFilters` invocation on newly ingested videos.
  - **Per-Channel Show Bible Filter & Tempo Scheduler (`src/services/topicFilter.ts`, `src/services/scheduler.ts`):**
    - Added batched `evaluatePendingChannelFilters` (up to 30 videos/channel per `callLlmJson` call) storing isolated `allow`/`reject` decisions in `channel_video_filters` without modifying global `videos.bouncer_status`.
    - Updated `rebuildChannelSchedule` to exclude per-channel `'reject'` rows, enforce `max_video_age_hours`, emit Off-Air `"Special Broadcast Ended"` slates past `expires_at`, and sort `news_desk` channels newest-`published_at`-first (while keeping cooldown & creator variety).
  - **Async Draft-Only "Scout a Channel" & Overnight Check (`src/services/director.ts`, `src/services/ratingsReview.ts`, `src/routes/api.ts`, `src/index.ts`):**
    - Implemented 3-step `scoutChannelNow` + `startScoutChannelJob` (`POST /api/director/scout` -> 202 + `GET /api/director/scout/:jobId`) and additive `applyScoutChannelDraft` (never deletes/overwrites existing channels; supports targeted playlists vs full channels; polls & filters immediately). Preserved new channel metadata in `applyDirectorDraft()` and `ratingsReview.ts`.
    - Added `POST /api/channels/:id/filter-eval`, `show_bible`/tempo CRUD on `/api/channels`, and gentle daily `runOvernightScoutCheck` (max 1 query for 1 enabled channel/night saving a pending draft).
  - **Tune-In Creator Banner, XMLTV & Admin UI (`src/routes/api.ts`, `src/services/epg.ts`, `web/src/components/{WatchView,DirectorPanel,ChannelsView,SourcesView}.tsx`):**
    - Enriched `/api/epg/guide` `currentSlot` & `nextSlot` with `creatorName` & `sourceId` and emitted `<sub-title lang="en">Creator Name</sub-title>` in `generateXmltv`.
    - Upgraded `WatchView.tsx` lower-third OSD banner with prominent video title + `by <creatorName>` attribution, `NEWS DESK` / `LIVE EVENT` tempo badges, `Up Next` creator, and 5s auto-flash on join/zap/slot change.
    - Added "Scout New Channel" async modal/drawer, pending Scout draft review (channel vs targeted playlist badges, editable Show Bible, pass/cut preview), and `ChannelsView.tsx` Show Bible / Tempo / Expiry / Overnight controls + "Re-run Show Bible Filter" button.
  - Added `tests/scout_channel.test.ts` (6 comprehensive test suites; 57/57 total Vitest tests passing).
- **Gotchas / Decisions:**
  - Playlist sources use unique key `playlist:<PL...>` in `youtube_sources.yt_channel_id` so the same creator's full channel and targeted playlists can coexist cleanly in `youtube_sources` without schema-breaking composite unique keys.
- **Next steps:**
  - Rebuild/redeploy Docker container on `tower` when ready.

## 2026-12-18 — Fix Expired EPG Schedule Showing STANDBY After Restart
- **Agent:** Gemini 4 Neon (Low)
- **Summary of changes:**
  - Triggered `POST /api/schedule/rebuild` on `tower` (`channelsScheduled: 37`, `slotsCreated: 4713`) to immediately restore all channels from `STANDBY`.
  - Updated `src/index.ts` startup check to verify active/future slot coverage (`end_time > now`) across all enabled channels instead of `COUNT(*) === 0` (which ignored expired schedules when historical rows existed).
  - Decoupled `rebuildAllSchedules()` from `pollAllSources()` inside the periodic `pollTimer` in `src/index.ts` so a failed RSS poll cannot prevent the 24-hour EPG horizon from being topped up.
- **Gotchas / Decisions:**
  - Startup rebuild uses `preserveCurrentSlot: true` so channels that still have valid active slots are not disrupted.

## 2026-12-18 — Director Auto-Pilot, Per-Channel Recency, Setting Explainers (`?`) & Admin UI Makeover Proposals
- **Agent:** Gemini 4 Neon (Medium)
- **Summary of changes:**
  - **Director Auto-Pilot & Per-Channel Recency (`src/db/schema.sql`, `src/db/index.ts`, `src/services/youtube.ts`, `src/services/director.ts`, `src/routes/api.ts`):**
    - Added `overnight_scout_auto_apply` (opt-in per-channel auto-apply for overnight scout) and `scout_recency` (`'auto' | 'hour' | 'today' | 'week' | 'month' | 'any'`) to `tv_channels` with idempotent SQLite migrations.
    - Added `YT_SEARCH_SP.HOUR` (`EgQIARAB`) for breaking/live event scouting down to the last hour, and updated `'auto'` evergreen overnight scout to search `'any'` time instead of restricting to `'month'`.
    - Updated `runOvernightScoutCheck()` to auto-apply via `applyScoutChannelDraft()` when `overnight_scout_auto_apply = 1` (leaving an `'applied'` audit record in `director_drafts`).
  - **Inline `?` Help Bubbles & New Channel Controls (`web/src/components/HelpTip.tsx`, `web/src/lib/settingHelp.ts`, `web/src/components/ChannelsView.tsx`, `web/src/components/SettingsView.tsx`):**
    - Added accessible hover/tap `?` tooltip bubbles (`HelpTip`) with plain-English explainers (referencing interacting settings) across all channel and global settings.
    - Added **Director Auto-Pilot** checkbox, **Scout Search Recency** selector, and quick age preset chips (`1h` / `6h` / `24h` / `72h` / `7d` / `Any`) on **Max Video Age**.
  - **Admin UI Makeover — Print TV Guide (`web/src/index.css`, `web/src/App.tsx`, `web/src/components/ChannelsView.tsx`, `web/src/components/HelpTip.tsx`, `design/admin-makeover/`):**
    - Created 4 side-by-side layout artboards on the Design Canvas (*Master Control Desk*, *Print TV Guide*, *Director's Room*, *Multiview Wall*) and implemented the chosen **Print TV Guide** aesthetic across the Admin UI (warm newsprint `#f5f3ee` canvas, crisp editorial white sheets, `#18181b` ink rules, broadcast cobalt `#1d4ed8` accents, tabular channel directory with search, and collapsible accordion sections in `ChannelsView.tsx`, while keeping `/watch` dark cinema mode untouched).
  - Added unit test in `tests/scout_channel.test.ts` verifying `scout_recency = 'hour'` (`sp=EgQIARAB`) and `overnight_scout_auto_apply = 1`.


## 2026-12-20 — 25-Channel "1999 Cable Box" Dial Reboot, Custom Broadcast Logos & Plex Episode Genre Fix
- **Agent:** Gemini 4 Neon (Medium)
- **Summary of changes:**
  - Audited all 37 live channels and 380 `tune_events` on `tower`, backed up SQLite to `/mnt/user/appdata/flowtube/flowtube.db.bak-pre25`, and rebuilt the live dial into a focused **25-channel 1999 Cable Box** lineup organized into 5 classic cable neighborhoods (News & Local, Early-2000s Discovery, Motors/Travel/Tech/Arcade, Prime TV & Plex 24/7, Music TV & 90s Nostalgia).
  - Imported 29 new YouTube sources for the new concept networks (`#10 World Explained`, `#12 How It's Made`, `#20 Wild & Untamed`, `#54 Stage & Classic Rock`, `#56 VHS Time Machine`), configured smart daytime/prime/late-night dayparts (`>=4m` to `<=75m` TV-length bouncer) and visual-hook Show Bibles across all YouTube channels, and added 4 24/7 Plex channels (`#40 Comedy Central`, `#44 Sci-Fi & Crime TV`, `#46 Cartoon Retro`, `#48 HBO Cinema`) plus late-night Plex Documentary takeover on `#18 Investigative Docs`.
  - Generated and uploaded 25 custom broadcast TV network logos to `POST /api/channels/:id/logo`.
  - Fixed a Plex API bug in `src/services/plex.ts` (`fetchPlexMoviesByLibraryGenre`): Plex attaches genres to TV Shows (`type=2`) rather than individual Episodes (`type=4`), so episode genre queries now pass `show.genre=<key>` instead of `genre=<key>` (verified live against `tower` Plex: `0` → `1,556` Comedy episodes). All 58/58 Vitest tests pass.
- **Gotchas / Decisions:**
  - `#40 Comedy Central`, `#44 Sci-Fi & Crime TV`, and `#46 Cartoon Retro` will populate their 24/7 episode schedules as soon as the `src/services/plex.ts` fix is pushed/redeployed to the `flowtube` container on `tower` and `POST /api/schedule/rebuild` runs.
- **Next steps:**
  - Deploy `src/services/plex.ts` fix to `tower` and rebuild EPG so the 3 Plex TV Show channels light up.
  - Phase 2: Fast-zap channel switching pass + **Director's Acquisitions Desk** (Sonarr + Radarr + Copyarr + Plex auto-pilot with strict disk/season budget).


## 2026-12-20 — Phase 2: Director's Acquisitions Desk (Sonarr + Radarr + Copyarr -> Plex Pipeline)
- **Agent:** Gemini Carbon (Medium)
- **Summary of changes:**
  - Added `acquisitions` table (`src/db/schema.sql`, `src/db/index.ts`) and Acquisitions Desk settings (`sonarr_url`, `sonarr_api_key`, `sonarr_allowed_indexer_ids`, `radarr_url`, `radarr_api_key`, `radarr_allowed_indexer_ids`, `copyarr_url`, `acq_enabled`, `acq_auto_download`, `acq_max_active_seasons=4`, `acq_max_weekly_movies=3`, `acq_max_budget_gb=200`, `acq_stall_timeout_hours=48`, `acq_min_seeders=3`) in `src/services/settings.ts`.
  - Built zero-dependency Sonarr v3/v4, Radarr v3/v7, and Copyarr clients (`src/services/arrClients.ts`) with private-tracker detection (`isLikelyPrivateIndexer`), strictly unmonitored series/movie registration (`monitored: false`, `flowtube-director` tag), fail-closed public-indexer release filtering (`isAcceptablePublicRelease`), complete-season enforcement (Season Pack or 100% episode coverage), and Copyarr `/api/jobs` transfer matching.
  - Built the 2-steps-ahead Acquisitions Desk engine (`src/services/acquisitions.ts`, `src/routes/api.ts`, `src/index.ts`): read-only AI Director scouting for Season-1 TV & Friday Night Movies, Dry-Run Public Search verification (`POST /api/acquisitions/:id/preview-public`), Copyarr → Sonarr/Radarr → Plex readiness watcher with automatic `rebuildChannelSchedule`, 75% Season-N progress lookahead to Season N+1, and 48h stall timeout cleanup.
  - Built the **Acquisitions** tab (`web/src/components/AcquisitionsView.tsx`, `web/src/App.tsx`) and Settings panel (`web/src/components/SettingsView.tsx`) with Safe Dry-Run / Live Auto-Pilot toggle, Allowed Public Indexers checkboxes (`PRIVATE` vs `PUBLIC` badges), budget dashboard, manual/AI scouting, and one-click `Test Public Search`.
  - Added `tests/acquisitions.test.ts` covering private-tracker fail-closed blocking, unmonitored Season-1-only registration, complete-season rule, Copyarr-to-Plex promotion, and 75% Season-2 lookahead.


## 2026-12-20 — Configurable Sonarr & Radarr Quality Profile Selectors
- **Agent:** Gemini 4 Neon (Medium)
- **Summary of changes:**
  - Added `sonarr_quality_profile_id` and `radarr_quality_profile_id` settings (`src/db/schema.sql`, `src/services/settings.ts`, `src/services/arrClients.ts`, `src/services/acquisitions.ts`) plus `GET /api/sonarr/profiles` and `GET /api/radarr/profiles` (`src/routes/api.ts`).
  - Added live-populated **Quality Profile** dropdowns (`Auto (HD - 720p/1080p)` + all profiles from Sonarr/Radarr) in `AcquisitionsView.tsx` and `SettingsView.tsx`, and added explicit profile verification in `tests/acquisitions.test.ts`.

## 2026-12-20 — Fix `/watch` Stuck on "Locking onto signal…" (`mpegts.js` Worker Crash)
- **Agent:** Gemini 4 Neon (Medium)
- **Summary of changes:**
  - Set `enableWorker: false` in `mpegts.createPlayer()` (`web/src/components/WatchView.tsx`) so `mpegts.js` runs on `PlayerEngineMainThread` instead of its `webworkify-webpack` blob Web Worker.
- **Gotchas / Decisions:**
  - Vite/Rollup production bundling breaks `mpegts.js`'s webpack-based blob worker, causing an uncaught `TypeError: Cannot read properties of undefined (reading 'call')` right after `MediaSource onSourceOpen` — silently preventing `GET /stream/:id` from ever being fetched and leaving `/watch` stuck on `"Locking onto signal…"`.

## 2026-12-21 — Enforce English Audio on Plex Channels & Dual-Audio Track Mapping
- **Agent:** Gemini 4 Neon (Medium)
- **Summary of changes:**
  - Updated `fetchPlexMoviesByLibraryGenre()` (`src/services/plex.ts`) to filter Plex queries with `audioLanguage=eng` by default (preventing non-English-only shows/movies like *The Eternaut* from being scheduled on Plex channels).
  - Added `findPreferredEnglishAudioIndex()` and `resolvePlexStreamInfo()` (`src/services/plex.ts`) and wired `preferredAudioIndex` into `buildFfmpegArgs()` (`src/services/streamer.ts`) so dual-audio Plex files explicitly map `-map 0:v:0 -map 0:a:<engIdx>?` instead of falling back to track 0.
  - Added unit test in `tests/cable_flow.test.ts` covering `audioLanguage=eng` query filtering, dual-audio English track selection, and ffmpeg `-map` args.

## 2026-12-21 — Global Subtitles / Closed Captions (Plex + YouTube) & `/watch` CC Toggle
- **Agent:** Gemini 4 Neon (Medium)
- **Summary of changes:**
  - Added global subtitle settings (`subtitles_enabled`, `subtitles_language` defaulting to `eng,dan` English → Danish fallback, and `subtitles_youtube_mode` defaulting to `auto` manual + auto-captions) across `src/db/schema.sql`, `src/services/settings.ts`, `src/routes/api.ts`, and `web/src/types.ts`.
  - Created `src/services/subtitles.ts` supporting Plex external sidecar HTTP downloads, Plex embedded SRT/ASS extraction cached in `CACHE_DIR/subs/`, YouTube WebVTT caption fetching via `yt-dlp` (with positive & negative caching), and zero-drift `-ss` PTS-shifted `libass` burn-in filters (`setpts=PTS+<seek>/TB,subtitles=...,setpts=PTS-STARTPTS`).
  - Wired subtitle resolution into `src/services/plex.ts` and `src/services/streamer.ts`, plus `StreamManager.restartActiveSessions()` triggered automatically when subtitle settings change via `PUT /api/settings`.
  - Added the **Subtitles / Closed Captions (Global)** settings card in `web/src/components/SettingsView.tsx`, help tips in `web/src/lib/settingHelp.ts`, and a live `CC` toggle button (plus `C` keyboard shortcut) in `web/src/components/WatchView.tsx`.
  - Added `tests/subtitles.test.ts` covering language priority, Plex external/embedded selection, YouTube VTT selection, PTS-shifted ffmpeg filter generation, and settings persistence.
