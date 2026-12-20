PRAGMA foreign_keys = ON;

-- Global app settings (maintenance window, Jellyfin API key, global vote bouncer defaults)
CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Seed sensible v1 defaults
INSERT OR IGNORE INTO settings (key, value) VALUES
    ('maintenance_enabled', 'true'),
    ('maintenance_start', '04:00'),
    ('maintenance_end', '05:00'),
    ('vote_bouncer_min_ratio', '0.75'),
    ('vote_bouncer_action', 'graveyard'), -- 'block' | 'graveyard' | 'allow'
    ('graveyard_start_hour', '01:00'),
    ('jellyfin_url', ''),
    ('jellyfin_api_key', ''),
    ('plex_url', ''),
    ('plex_token', ''),
    ('hw_accel', 'auto'), -- 'auto' | 'nvenc' | 'vaapi' | 'cpu'
    ('yt_stream_quality', '720p'), -- '480p' | '720p' | '1080p' | '1440p' | '4k'
    ('subtitles_enabled', 'false'),
    ('subtitles_language', 'eng,dan'), -- 'eng,dan' | 'eng' | 'dan,eng' | 'dan'
    ('subtitles_youtube_mode', 'auto'), -- 'auto' | 'manual' | 'off'
    ('llm_provider', 'disabled'), -- 'disabled' | 'openai' | 'anthropic' | 'gemini' | 'paseo'
    ('llm_api_key', ''),
    ('llm_base_url', ''),
    ('llm_model', ''),
    ('director_review_enabled', 'false'),
    ('discord_webhook_url', ''),
    ('flowtube_public_url', ''),
    ('director_last_review_at', ''),
    ('director_last_attempt_at', ''),
    ('xtream_username', 'flowtube'),
    ('xtream_password', 'flowtube'),
    ('overnight_scout_last_run_at', ''),
    ('sonarr_url', ''),
    ('sonarr_api_key', ''),
    ('sonarr_allowed_indexer_ids', ''),
    ('sonarr_quality_profile_id', '0'),
    ('radarr_url', ''),
    ('radarr_api_key', ''),
    ('radarr_allowed_indexer_ids', ''),
    ('radarr_quality_profile_id', '0'),
    ('copyarr_url', ''),
    ('acq_enabled', 'false'),
    ('acq_auto_download', 'false'),
    ('acq_max_active_seasons', '4'),
    ('acq_max_weekly_movies', '3'),
    ('acq_max_budget_gb', '200'),
    ('acq_stall_timeout_hours', '48'),
    ('acq_min_seeders', '3'),
    ('acq_last_scout_at', '');

-- Imported YouTube subscriptions (polled via free RSS feeds)
CREATE TABLE IF NOT EXISTS youtube_sources (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    yt_channel_id TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    rss_url TEXT NOT NULL,
    source_type TEXT DEFAULT 'channel', -- 'channel' | 'playlist'
    poll_priority TEXT DEFAULT 'normal', -- 'normal' | 'hourly'
    last_polled_at DATETIME,
    enabled INTEGER DEFAULT 1,
    uploads_per_month REAL DEFAULT 0,
    avg_duration_sec INTEGER DEFAULT 0,
    last_upload_at DATETIME,
    is_dormant INTEGER DEFAULT 0
);

-- User-defined linear TV channels (e.g., 8-15 themed networks)
CREATE TABLE IF NOT EXISTS tv_channels (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_number INTEGER UNIQUE NOT NULL,
    name TEXT NOT NULL,
    logo_url TEXT,
    post_prime_source TEXT DEFAULT 'off', -- 'off' | 'library_genre' | 'playlist' | 'plex_library_genre' | 'plex_playlist' | 'yt_longform'
    post_prime_config TEXT DEFAULT '{}',  -- JSON: e.g. {"library_id":"...", "genre":"Sci-Fi"} or {"playlist_id":"..."}
    post_prime_start TEXT DEFAULT '22:30',
    allow_movie_overrun INTEGER DEFAULT 1, -- 1 = always let movie finish
    enabled INTEGER DEFAULT 1,
    rewrite_titles INTEGER DEFAULT 0,      -- 1 = opt-in AI EPG title rewriter
    loop_pool INTEGER DEFAULT 1,           -- 1 = allow looping backlog when cooldown exhausted
    repeat_cooldown_hours INTEGER DEFAULT 24,
    broadcast_start_hour TEXT,             -- optional 'HH:MM' daily broadcast window start
    broadcast_end_hour TEXT,               -- optional 'HH:MM' daily broadcast window end
    channel_mode TEXT DEFAULT 'youtube',   -- 'youtube' | 'plex_247' | 'jellyfin_247' | 'youtube_live'
    channel_mode_config TEXT DEFAULT '{}', -- JSON config for non-YouTube / live channels
    show_bible TEXT,                       -- plain-text editorial Airs/Cuts rule for this channel
    channel_tempo TEXT DEFAULT 'evergreen',-- 'evergreen' | 'news_desk'
    max_video_age_hours INTEGER,           -- nullable age cap (e.g. 48/72 for news_desk events)
    expires_at DATETIME,                   -- nullable end timestamp for temporary event channels
    scout_topic TEXT,                      -- original user pitch for future overnight re-scouting
    overnight_scout_enabled INTEGER DEFAULT 0,
    overnight_scout_auto_apply INTEGER DEFAULT 0, -- 1 = auto-apply overnight scout additions without manual approval
    scout_recency TEXT DEFAULT 'auto'      -- 'auto' | 'hour' | 'today' | 'week' | 'month' | 'any'
);

-- Many-to-many mapping: assign YouTube subscriptions to one or more TV channels
CREATE TABLE IF NOT EXISTS channel_source_map (
    tv_channel_id INTEGER NOT NULL,
    youtube_source_id INTEGER NOT NULL,
    PRIMARY KEY (tv_channel_id, youtube_source_id),
    FOREIGN KEY (tv_channel_id) REFERENCES tv_channels(id) ON DELETE CASCADE,
    FOREIGN KEY (youtube_source_id) REFERENCES youtube_sources(id) ON DELETE CASCADE
);

-- Per-channel dayparting rules (Morning, Afternoon, Prime Time, etc.)
CREATE TABLE IF NOT EXISTS dayparts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tv_channel_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    start_time TEXT NOT NULL, -- 'HH:MM'
    end_time TEXT NOT NULL,   -- 'HH:MM'
    min_duration_sec INTEGER DEFAULT 0,
    max_duration_sec INTEGER DEFAULT 0, -- 0 = no limit
    min_vote_ratio REAL DEFAULT 0.0,
    FOREIGN KEY (tv_channel_id) REFERENCES tv_channels(id) ON DELETE CASCADE
);

-- Cached video metadata from RSS + Return YouTube Dislike (RYD) scoring
CREATE TABLE IF NOT EXISTS videos (
    yt_video_id TEXT PRIMARY KEY,
    youtube_source_id INTEGER NOT NULL,
    title TEXT NOT NULL,                   -- immutable original YouTube title (never overwritten by AI)
    epg_title TEXT,                        -- optional rewritten cable-TV guide title (EPG falls back to title)
    description TEXT,
    thumbnail_url TEXT,
    duration_sec INTEGER NOT NULL,
    published_at DATETIME NOT NULL,
    ryd_ratio REAL,            -- Crowdsourced like/dislike ratio (nullable)
    like_view_ratio REAL,      -- Fallback signal if RYD is missing
    bouncer_status TEXT DEFAULT 'ok', -- 'ok' | 'graveyard' | 'blocked'
    last_aired_at DATETIME,
    FOREIGN KEY (youtube_source_id) REFERENCES youtube_sources(id) ON DELETE CASCADE
);

-- Generated 24-hour EPG schedule (source of truth for XMLTV + lazy-tuning seek_offset)
CREATE TABLE IF NOT EXISTS schedule_slots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tv_channel_id INTEGER NOT NULL,
    item_type TEXT NOT NULL,   -- 'youtube' | 'youtube_live' | 'jellyfin_movie' | 'plex_movie' | 'maintenance'
    external_id TEXT NOT NULL, -- yt_video_id or Jellyfin/Plex Item ID
    title TEXT NOT NULL,
    description TEXT,
    thumbnail_url TEXT,
    start_time DATETIME NOT NULL,
    end_time DATETIME NOT NULL,
    duration_sec INTEGER NOT NULL,
    FOREIGN KEY (tv_channel_id) REFERENCES tv_channels(id) ON DELETE CASCADE
);

-- Lazy-tune viewer session watch-time telemetry
CREATE TABLE IF NOT EXISTS tune_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tv_channel_id INTEGER NOT NULL,
    started_at DATETIME NOT NULL,
    ended_at DATETIME NOT NULL,
    duration_sec INTEGER NOT NULL,
    is_surf_flip INTEGER DEFAULT 0, -- 1 when duration_sec < 15 (channel-surf flip)
    yt_video_id TEXT,
    youtube_source_id INTEGER,
    FOREIGN KEY (tv_channel_id) REFERENCES tv_channels(id) ON DELETE CASCADE
);

-- Per-channel Show Bible inclusion/exclusion decisions (isolated from global videos.bouncer_status)
CREATE TABLE IF NOT EXISTS channel_video_filters (
    tv_channel_id INTEGER NOT NULL,
    yt_video_id TEXT NOT NULL,
    decision TEXT NOT NULL, -- 'allow' | 'reject'
    reason TEXT,
    evaluated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (tv_channel_id, yt_video_id),
    FOREIGN KEY (tv_channel_id) REFERENCES tv_channels(id) ON DELETE CASCADE,
    FOREIGN KEY (yt_video_id) REFERENCES videos(yt_video_id) ON DELETE CASCADE
);

-- Reviewable AI TV Director drafts (never auto-published to live M3U/XMLTV)
CREATE TABLE IF NOT EXISTS director_drafts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL DEFAULT 'initial_lineup', -- 'initial_lineup' | 'ratings_review' | 'scout_channel'
    status TEXT NOT NULL DEFAULT 'pending',      -- 'pending' | 'applied' | 'discarded'
    director_memo TEXT NOT NULL DEFAULT '',
    proposal_json TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    applied_at DATETIME
);

-- Critical index for instant "what is airing right now?" lookups on tune-in
CREATE INDEX IF NOT EXISTS idx_schedule_channel_time
    ON schedule_slots (tv_channel_id, start_time, end_time);

CREATE INDEX IF NOT EXISTS idx_videos_source_status
    ON videos (youtube_source_id, bouncer_status, published_at DESC);

CREATE INDEX IF NOT EXISTS idx_tune_events_channel_started
    ON tune_events (tv_channel_id, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_channel_video_filters_decision
    ON channel_video_filters (tv_channel_id, decision);

CREATE INDEX IF NOT EXISTS idx_director_drafts_status_created
    ON director_drafts (status, created_at DESC);

-- Phase 2: Director's Acquisitions Desk (Sonarr + Radarr + Copyarr -> Plex pipeline)
CREATE TABLE IF NOT EXISTS acquisitions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    media_kind TEXT NOT NULL,                 -- 'tv_season' | 'movie'
    tv_channel_id INTEGER,                    -- target Plex channel (e.g. #40, #44, #46, #48)
    title TEXT NOT NULL,
    year INTEGER,
    external_id INTEGER NOT NULL,             -- tvdbId (for tv_season) or tmdbId (for movie)
    season_number INTEGER NOT NULL DEFAULT 0, -- 1..N for tv_season, 0 for movie
    arr_item_id INTEGER,                      -- Sonarr series.id or Radarr movie.id once added
    status TEXT NOT NULL DEFAULT 'planned',   -- 'planned' | 'searching' | 'downloading' | 'transferring' | 'indexing' | 'ready' | 'stalled' | 'cancelled'
    indexer_id INTEGER,                       -- matched/grabbed public indexer ID
    indexer_name TEXT,                        -- matched/grabbed public indexer name
    release_guid TEXT,                        -- matched release GUID
    release_title TEXT,                       -- matched/grabbed release title
    seeders INTEGER,                          -- seeders at search/grab time
    size_bytes INTEGER NOT NULL DEFAULT 0,    -- estimated/grabbed/on-disk size in bytes
    episode_count INTEGER NOT NULL DEFAULT 0, -- expected episode count in season (1 for movie)
    episode_file_count INTEGER NOT NULL DEFAULT 0, -- imported file count in Sonarr/Radarr
    copyarr_job_state TEXT,                   -- 'queued' | 'running' | 'done' | 'failed' | null
    plex_rating_key TEXT,                     -- verified Plex ratingKey once indexed
    rationale TEXT,                           -- Director's pitch why this fits the channel
    last_error TEXT,
    requested_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    grabbed_at DATETIME,
    copyarr_done_at DATETIME,
    ready_at DATETIME,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(media_kind, external_id, season_number),
    FOREIGN KEY (tv_channel_id) REFERENCES tv_channels(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_acquisitions_status_updated
    ON acquisitions (status, updated_at DESC);
