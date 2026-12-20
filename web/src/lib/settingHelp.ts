/**
 * Short, plain-English explainers for every FlowTube channel & global setting.
 * Explicitly calls out when two settings interact with each other.
 */
export const SETTING_HELP = {
  // Channel Editor — Programming & Broadcast Rules
  channel_mode:
    'Picks what powers this channel: YouTube VOD rotates your assigned subscriptions, Plex/Jellyfin 24/7 loops your local library or playlists, and YouTube Live proxies a 24/7 livestream.',
  rewrite_titles:
    'Turns loud ALL-CAPS YouTube clickbait into calm TV-guide titles during RSS ingest. Requires an AI Provider in Settings. Original titles stay untouched.',
  loop_pool:
    'If every video is still inside its Repeat Cooldown, turning this ON lets FlowTube replay older clips instead of showing an Off-Air standby slate. Essential for small channels.',
  repeat_cooldown_hours:
    'How many hours before the same video can air again on this channel. If the pool runs dry, Loop Pool decides whether to replay anyway or go to Standby.',
  broadcast_window:
    'Optional daily on-air hours (e.g. 07:00–23:00). Outside this window the channel shows an Off-Air SMPTE slate. Leave blank to broadcast 24/7. Works alongside the global Maintenance Window.',

  // Channel Editor — Show Bible, Tempo, Recency & Director Scout
  show_bible:
    'Your channel’s editorial bouncer ("Airs: … / Cuts: …"). Uses the AI Provider in Settings to filter incoming videos for THIS channel only — other channels sharing the same YouTube source are untouched.',
  channel_tempo:
    'Evergreen polls sources every 6 hours for a balanced mix. News Desk polls every hour and sorts newest-first — pair with Max Video Age and Scout Recency for live events or breaking news.',
  max_video_age_hours:
    'Hard cutoff for what can AIR on this channel (in hours, e.g. 1h, 6h, 24h, 72h). Older videos are skipped in the schedule. Combine with Scout Recency so the Director also searches fresh uploads, and Loop Pool if a tight window might run dry.',
  scout_recency:
    'How far back YouTube search looks when Overnight Re-Scout hunts for new sources. "Auto" uses This Week for News Desk and Any Time for Evergreen. Set to Last Hour or Today for breaking events like the Olympics.',
  expires_at:
    'Optional end date for pop-up or event channels (like the Olympics). After this timestamp, the channel switches to a "Special Broadcast Ended" slate and stops overnight scouting.',
  scout_topic:
    'The search pitch the Director uses during Overnight Re-Scout to hunt for new YouTube channels and playlists. Leave blank to fall back to the channel name.',
  overnight_scout_enabled:
    'Lets the Director quietly search YouTube once a night (using Scout Topic + Scout Recency) for new sources that fit your Show Bible. Normally stages a pending draft for you to approve.',
  overnight_scout_auto_apply:
    'Director Auto-Pilot: automatically adds new sources found by Overnight Re-Scout without waiting for your approval, polls them, and runs your Show Bible filter immediately. Only works when Overnight Re-Scout is ON. Never removes existing sources.',

  // Channel Editor — Post-Prime-Time
  post_prime_source:
    'Switches this YouTube channel to a late-night movie or playlist block (from Plex, Jellyfin, or long-form YouTube) after Starts At. Requires Plex or Jellyfin configured in Settings.',
  post_prime_start:
    'Local time when late-night Post-Prime-Time programming kicks in. If Allow Movie Overrun is on, a movie starting before the Maintenance Window will finish before maintenance begins.',
  allow_movie_overrun:
    'Lets a late-night movie finish playing instead of cutting off mid-climax when the Maintenance Window or next daypart starts.',

  // Global Settings — Maintenance
  maintenance_enabled:
    'Schedules a daily off-air slate (classic TV sign-off) for housekeeping. Channels with Allow Movie Overrun enabled will still finish an active movie first.',
  maintenance_window:
    'Start and end time (in your server timezone) for the daily maintenance slate. Overrides normal YouTube rotation during this window.',

  // Global Settings — Vote-Ratio Bouncer
  vote_bouncer_min_ratio:
    'Minimum upvote percentage (via Return YouTube Dislike, with like-to-view fallback) for a video to air freely during daytime. Videos below this trigger the Low-Scoring Video Action.',
  vote_bouncer_action:
    'What happens to videos below Minimum Upvote Ratio: Graveyard banishes them to late-night hours, Block hides them completely, and Allow turns the bouncer off.',
  graveyard_start_hour:
    'Local hour when banished Graveyard Shift videos are allowed to air (until the Maintenance Window). Only applies when Low-Scoring Video Action is set to Graveyard.',

  // Global Settings — AI Provider
  llm_provider:
    'Powers the AI TV Director, Clickbait Title Rewriter, Show Bible filtering, and 14-Day Ratings Memo. Never called during live video streaming. Paseo uses your existing subscriptions with no API key.',
  llm_model:
    'Optional model override (e.g. antigravity/gemini-4-neon or gpt-4o-mini). Leave blank to use the provider’s fast default.',
  llm_api_key:
    'API key for OpenAI/Anthropic/Gemini, or daemon password for Paseo (leave blank if your Paseo daemon has no password).',
  llm_base_url:
    'Custom endpoint for Ollama/OpenRouter, or your Paseo daemon host:port (e.g. 192.168.50.50:6767).',

  // Global Settings — 14-Day Ratings Memo
  director_review_enabled:
    'Every 14 days, the Director analyzes real watch time (ignoring <15s channel-surf flips), posts a ratings memo + Sweeps Week Awards to Discord, and stages a pending lineup draft. Requires an AI Provider.',
  discord_webhook_url:
    'Plain Discord channel webhook URL where the 14-day Director Ratings Memo is posted.',
  flowtube_public_url:
    'The URL embedded in Discord memos so clicking "Review Draft" opens your FlowTube Admin UI directly.',

  // Global Settings — Hardware & Quality
  hw_accel:
    'Offloads live MPEG-TS transcoding to your GPU (NVENC/VAAPI) instead of CPU. Auto probes your GPU on startup and falls back to CPU automatically if a stream fails.',
  yt_stream_quality:
    'Sets BOTH the YouTube source resolution fetched by yt-dlp and the live MPEG-TS broadcast output. Higher resolutions look sharper but use more GPU/bandwidth.',
  subtitles_enabled:
    'Global switch that burns closed captions directly into the live MPEG-TS broadcast for all channels (works in /watch, Plex, Jellyfin, and Xbox Edge). Can also be toggled live with the CC button or C key in /watch.',
  subtitles_language:
    'Language priority when picking subtitles from Plex (external sidecar or embedded SRT/ASS) and YouTube captions. Falls back to the second language if the first is missing.',
  subtitles_youtube_mode:
    'Controls whether YouTube channels fetch manual + auto-generated captions, manual captions only, or skip YouTube captions (Plex only).',

  // Global Settings — Plex / Jellyfin / Xtream
  plex_server:
    'Connects your Plex server so channels can run 24/7 Plex libraries/playlists or late-night Post-Prime-Time movies.',
  xtream_codes:
    'Credentials for Xtream-compatible IPTV apps (Xbox, Smart TVs, TiviMate). Leave password blank to accept any password on your LAN.',
  jellyfin_server:
    'Connects your Jellyfin server for 24/7 Jellyfin channels or Post-Prime-Time movie blocks.',
} as const;
