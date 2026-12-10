# FlowTube

**FlowTube** is a standalone, self-hosted Docker application that turns your YouTube subscriptions into a linear, "flow TV" experience with a full 24-hour Electronic Program Guide (EPG). Tune into any channel from **Plex** (via Live TV & DVR / HDHomeRun emulation) or **Jellyfin** (via M3U + XMLTV) and drop straight into videos mid-playback—just like traditional cable TV.

---

## Why FlowTube Exists

- **Channel-surf instead of scrolling algorithms:** Group your favorite YouTube creators into themed linear networks (e.g., *Tech*, *Hobbies*, *Science*, *Late-Night Films*) and flip between them from your couch.
- **Zero idle CPU or bandwidth:** Unwatched channels never transcode in the background. Streams spin up lazily on demand and shut down cleanly after the last viewer disconnects.
- **No YouTube API keys or personal cookies:** Add subscriptions via built-in **YouTube Channel Search**, the 10-second **Quick-Grab** browser export script, **Smart URL Paste** (video URLs, Shorts, `@handles`, channel URLs, or `UC...` IDs), or Google Takeout CSV. Feeds are polled via free YouTube Atom RSS feeds, and `yt-dlp` resolves raw streams without requiring personal YouTube cookies.
- **Single container, zero microservice bloat:** One Docker container (`node:22-bookworm-slim` + `ffmpeg` + `yt-dlp`) backed by a single SQLite database on Unraid.

---

## Architecture Overview

```mermaid
flowchart LR
  subgraph Ingestion["Data Ingestion (Quota-Free)"]
    RSS["YouTube Atom RSS Feeds"] --> Poller["RSS Poller + Duration Lookup"]
    RYD["Return YouTube Dislike API"] --> Bouncer["Vote-Ratio Bouncer"]
    Poller --> Bouncer
  end

  subgraph Core["FlowTube Container (Port 8484)"]
    Bouncer --> DB[("SQLite (WAL)\nflowtube.db")]
    DB --> Scheduler["24h Scheduler\nDayparts · Post-Prime · Reset"]
    Scheduler --> DB
    DB --> EPG["/epg.xml · /playlist.m3u\n/discover.json · /lineup.json"]
    DB --> Streamer["Lazy Stream Proxy\n/stream/:channelId"]
    UI["Calm Web UI (React + Tailwind)"] <--> DB
  end

  subgraph Media["On-Demand Media Sources"]
    YT["yt-dlp (YouTube)"] --> Streamer
    PlexSrc["Plex Server\n(Post-Prime Movies)"] --> Streamer
    JFSrc["Jellyfin Server\n(Post-Prime Movies)"] --> Streamer
  end

  Streamer -->|"ffmpeg MPEG-TS\n(NVENC / VAAPI / CPU)"| Clients["Plex Live TV & DVR\nJellyfin Live TV"]
  EPG --> Clients
```

### How Lazy Zero-Drift Tuning Works
1. When a client tunes into `GET /stream/:channelId`, FlowTube queries `schedule_slots` in SQLite for the currently airing program and computes `seek_offset = now - scheduled_start_time`.
2. FlowTube resolves the media URL on demand (`yt-dlp` for YouTube, direct original-file stream for Plex/Jellyfin, or a standby slate during maintenance) and launches `ffmpeg` with fast pre-input seeking (`-ss <seek_offset>`).
3. Multiple viewers tuning into the same channel share a single `ffmpeg` MPEG-TS stream (fan-out).
4. When the current video finishes while viewers are still connected, FlowTube seamlessly advances to the next scheduled slot. When the last viewer disconnects, a 5-second grace period absorbs player probe reconnects before stopping `ffmpeg`.

---

## Features

- **Linear TV Channels & Grouping:** Create custom themed networks and assign YouTube subscriptions many-to-many across channels.
- **Per-Channel Dayparting:** Define time-based programming blocks (e.g., *Morning* `<15m`, *Afternoon* medium, *Prime Time* long-form / high vote ratio) with graceful fallback so channels never go blank.
- **Vote-Ratio Bouncer (Quality Filter):** Scores incoming videos via the Return YouTube Dislike (RYD) API with a like-to-view ratio fallback. Configure low-scoring videos to be **Banished to the Graveyard Shift** (after `01:00`), **Blocked completely**, or **Allowed**.
- **Post-Prime-Time Programming (Per Channel):**
  - `Off` — continue normal YouTube rotation
  - `Plex — Library + Genre` — pull random movies matching a Plex library & genre
  - `Plex — Playlist` — pull items from a Plex video playlist
  - `Jellyfin — Library + Genre` — pull movies matching a Jellyfin library & genre
  - `Jellyfin — Playlist` — pull items from a Jellyfin playlist
  - `YouTube Long-Form / Films` — prioritize 20+ minute videos from assigned subscriptions
  - **Movie Overrun Protection:** Always lets late-night movies finish even if they run past the block end time.
- **Daily Reset / Maintenance Window:** Configurable daily window (default `04:00–05:00`, toggleable on/off) that absorbs late-night movie overruns and realigns the 24-hour clock-anchored EPG.
- **Hardware Transcoding (GPU Acceleration):**
  - Automatic startup probe for **NVIDIA NVENC** (`h264_nvenc`, e.g., Quadro P1000) and **VAAPI** (`/dev/dri/renderD128`), selectable in Settings (`auto` | `nvenc` | `vaapi` | `cpu`).
  - Uses software decode + `h264_nvenc` encode for 100% compatibility across mixed YouTube AV1/VP9/H.264 and Plex HEVC/H.264 streams, with automatic CPU (`libx264`) fallback if a hardware encode fails.
- **HDHomeRun Emulation + M3U/XMLTV:** Works natively with **Plex Live TV & DVR** (`/discover.json`, `/lineup.json`, `/lineup_status.json`, `/device.xml`) and **Jellyfin Live TV** (`/playlist.m3u`, `/epg.xml`).
- **Calm Web UI:** Manage subscriptions, channels, dayparts, post-prime-time sources, Vote Bouncer, hardware transcoding, live "On Air Now" status, active viewer counts, and manual EPG rebuilds from your browser.

---

## Quick Start (Unraid / Docker Compose)

FlowTube runs as a single Docker container using the included `Dockerfile` and `docker-compose.yml`:

```yaml
services:
  flowtube:
    build: .
    container_name: flowtube
    restart: unless-stopped
    runtime: nvidia
    ports:
      - "8484:8484"
    environment:
      - TZ=Europe/Copenhagen
      - PUID=99
      - PGID=100
      - DB_PATH=/data/flowtube.db
      - CACHE_DIR=/tmp/flowtube-cache
      - NVIDIA_VISIBLE_DEVICES=all
      - NVIDIA_DRIVER_CAPABILITIES=compute,video,utility
    volumes:
      - /mnt/user/appdata/flowtube:/data
    tmpfs:
      - /tmp/flowtube-cache:size=2G
```

Build and start on Unraid:
```bash
docker-compose up -d --build
```

Open the Web UI at `http://<unraid-ip>:8484`.

> **Note:** If you do not have an NVIDIA GPU or `nvidia` Docker runtime on your host, remove `runtime: nvidia` and the `NVIDIA_*` environment variables (or mount `/dev/dri:/dev/dri` for Intel/AMD VAAPI). FlowTube automatically detects available hardware at startup and falls back to CPU (`libx264`).

---

## Connecting Clients

### Plex (Live TV & DVR)
1. Open **Plex Settings → Live TV & DVR → Set Up Plex DVR**.
2. Click **Don't see your HDHomeRun device? Enter its network address manually** and enter:
   ```
   http://<unraid-ip>:8484
   ```
3. For the program guide, choose **Have an XMLTV guide on your server?** and enter:
   ```
   http://<unraid-ip>:8484/epg.xml
   ```
4. Map your FlowTube channels and save.

### Plex Post-Prime-Time Movies
1. In FlowTube Web UI → **Settings**, enter your Plex URL (e.g., `http://<unraid-ip>:32400`) and your `X-Plex-Token`, click **Test Plex Connection**, and save.
2. In **Channels**, choose **Plex — Library + Genre** or **Plex — Playlist** under Post-Prime-Time Programming, select your library/genre or playlist, and rebuild the EPG.

### Jellyfin (Live TV)
1. Open **Jellyfin Dashboard → Live TV**.
2. Add an **M3U Tuner** with URL `http://<unraid-ip>:8484/playlist.m3u`.
3. Add an **XMLTV** Guide Data Provider with URL `http://<unraid-ip>:8484/epg.xml`.
4. (Optional) Add your Jellyfin URL and API key in FlowTube **Settings** to enable Jellyfin post-prime-time movies.

---

## Endpoints Reference

### Tuner & EPG Endpoints
| Endpoint | Purpose |
| :--- | :--- |
| `GET /playlist.m3u` | M3U channel playlist for Jellyfin / IPTV clients |
| `GET /epg.xml` | 24-hour XMLTV EPG guide |
| `GET /stream/:channelId` | Lazy on-demand MPEG-TS stream proxy with zero-drift `seek_offset` |
| `GET /discover.json` | HDHomeRun device discovery (Plex) |
| `GET /lineup.json` | HDHomeRun channel lineup (Plex) |
| `GET /lineup_status.json` | HDHomeRun scan status (Plex) |
| `GET /device.xml` | HDHomeRun UPnP device description |

### Web UI REST API
- `GET /api/health` — container healthcheck
- `GET /api/status` — live currently-airing slots, next up, active viewer counts, and active GPU encoder status
- `GET / PUT /api/settings` — maintenance window, Vote Bouncer, hardware acceleration, Plex & Jellyfin credentials
- `GET / POST / PATCH / DELETE /api/sources` — search YouTube channels (`/api/sources/search`), quick-add (`/api/sources`), import Quick-Grab JSON / Smart URLs / Takeout CSV (`/api/sources/import`), and poll RSS feeds (`/api/sources/poll`)
- `GET / POST / PUT / DELETE /api/channels` — manage TV channels, assigned sources, post-prime-time config, and per-channel dayparts (`/api/channels/:id/dayparts`)
- `POST /api/schedule/rebuild` — trigger immediate 24h EPG schedule generation
- `POST /api/titles/rewrite` — batch-rewrite pending clickbait titles for opt-in channels (`rewrite_titles = 1`)
- `POST /api/director/propose`, `GET /api/director/drafts`, `POST /api/director/drafts/:id/{apply,discard}` — AI TV Director draft-and-review workflow (never auto-publishes)
- `POST /api/director/review` — manually trigger the 14-day Director Ratings Memo & Discord webhook
- `POST / GET /api/plex/*` & `/api/jellyfin/*` — test connections and list libraries, genres, and playlists

---

## Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `8484` | HTTP listening port |
| `DB_PATH` | `./data/flowtube.db` (`/data/flowtube.db` in Docker) | SQLite database file path |
| `CACHE_DIR` | `/tmp/flowtube-cache` | Temporary cache directory |
| `TZ` | `Europe/Copenhagen` (in Compose) | Local timezone for dayparts, graveyard shift, and maintenance reset |
| `HOST_URL` | *(auto-detected from `Host` header)* | Optional public base URL override for M3U / HDHomeRun links |
| `POLL_INTERVAL_MINUTES` | `60` | Background YouTube RSS poll & rolling EPG refresh interval |
| `SCHEDULE_HORIZON_HOURS` | `26` | How many hours ahead to generate EPG slots |
| `TUNER_COUNT` | `8` | Advertised HDHomeRun tuner count for Plex |
| `LLM_PROVIDER` | `disabled` | Optional AI provider (`paseo`, `openai`, `anthropic`, `gemini`, or `disabled`) |
| `LLM_API_KEY` | *(unset)* | API key for API-key providers (or provider-specific `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `GEMINI_API_KEY`; not needed for `paseo`) |
| `LLM_BASE_URL` / `PASEO_HOST` | *(provider default)* | Custom API base URL (e.g., Ollama, OpenRouter) or Paseo daemon host (e.g. `192.168.50.50:6767`) |
| `LLM_MODEL` | *(provider default)* | Model override (or Paseo `provider/model` like `antigravity/gemini-4-neon` or `claude/haiku`) |
| `DISCORD_WEBHOOK_URL` | *(unset)* | Plain Discord webhook URL for 14-day Director Ratings Memos |
| `FLOWTUBE_PUBLIC_URL` | *(auto-detected / `HOST_URL`)* | Public FlowTube URL used for direct review links in Discord memos |

---

## Project Layout & Local Development

```text
flowtube/
├── Dockerfile              # Multi-stage Node 22 + ffmpeg + yt-dlp image
├── docker-compose.yml      # Unraid deployment with NVIDIA GPU passthrough
├── src/
│   ├── index.ts            # Fastify bootstrap, HW probe, background poll loop
│   ├── config.ts           # Environment variable configuration
│   ├── db/                 # SQLite schema (schema.sql) & typed DB opener
│   ├── services/           # youtube, bouncer, plex, jellyfin, scheduler, epg, streamer
│   ├── routes/             # tuner.ts (M3U/XMLTV/HDHR/stream) & api.ts (REST)
│   └── utils/              # Timezone-aware HH:MM & XMLTV date helpers
├── web/                    # React 19 + Vite + Tailwind CSS v4 Web UI
├── tests/                  # Vitest unit & integration test suite
└── docs/                   # DECISIONS.md & AGENT_LOG.md
```

### Commands
```bash
npm install && npm --prefix web install   # Install dependencies
npm run dev                               # Backend dev server (tsx watch)
npm run dev:web                           # Frontend Vite dev server
npm run typecheck                         # TypeScript check (server + web)
npm run build                             # Compile backend (dist/) & frontend (web/dist/)
npm test                                  # Run Vitest suite
```
