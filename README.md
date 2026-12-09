# FlowTube

**FlowTube** is a standalone, self-hosted Docker application that turns your YouTube subscriptions into a linear, "flow TV" experience with a full 24-hour Electronic Program Guide (EPG). Tune into any channel in **Plex** (via Live TV & DVR / HDHomeRun emulation) or **Jellyfin** (via M3U + XMLTV) and drop straight into videos mid-playback—just like traditional cable TV.

## How It Works
- **No background transcoding:** Unwatched channels consume zero CPU/bandwidth. When a viewer tunes into `/stream/:channelId`, FlowTube checks the currently scheduled program in SQLite, calculates `seek_offset = now - scheduled_start_time`, resolves the stream via `yt-dlp` (or Jellyfin API for post-prime-time movies), and pipes an MPEG-TS stream via `ffmpeg`. Multiple viewers on the same channel share one stream.
- **No personal YouTube cookies or Data API quotas:** Subscriptions are imported manually (Google Takeout CSV, OPML, or channel URLs/handles/IDs) and polled via free YouTube Atom RSS feeds.
- **Vote-Ratio Bouncer:** Scores videos using the Return YouTube Dislike (RYD) API (falling back to like-to-view ratio) and either blocks low-scoring videos, banishes them to the Graveyard Shift (after `01:00`), or allows them.
- **Dayparting & Post-Prime-Time:** Group subscriptions into themed TV channels, configure time-based duration/quality dayparts, and optionally play late-night movies from Jellyfin (`Library + Genre` or `Playlist`) or long-form YouTube with movie-overrun protection and a daily `04:00–05:00` maintenance reset window.

## Quick Start (Unraid / Docker Compose)
```bash
docker-compose up -d --build
```
Open the Web UI at `http://<unraid-ip>:8484`.

### Connecting Clients
- **Plex (Live TV & DVR):** Add tuner manually at `http://<unraid-ip>:8484` (HDHomeRun emulation via `/discover.json` & `/lineup.json`) and set XMLTV guide to `http://<unraid-ip>:8484/epg.xml`.
- **Jellyfin (Live TV):** Add M3U Tuner `http://<unraid-ip>:8484/playlist.m3u` and XMLTV Guide `http://<unraid-ip>:8484/epg.xml`.

## Local Development
```bash
npm install && npm --prefix web install
npm run build
npm test
npm start
```
