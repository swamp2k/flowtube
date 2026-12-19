import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

export type DB = Database.Database;

export type YoutubeSourceType = 'channel' | 'playlist';
export type PollPriority = 'normal' | 'hourly';
export type ChannelTempo = 'evergreen' | 'news_desk';
export type DirectorDraftKind = 'initial_lineup' | 'ratings_review' | 'scout_channel';

export interface YoutubeSourceRow {
  id: number;
  yt_channel_id: string;
  name: string;
  rss_url: string;
  source_type: YoutubeSourceType;
  poll_priority: PollPriority;
  last_polled_at: string | null;
  enabled: number;
  uploads_per_month: number;
  avg_duration_sec: number;
  last_upload_at: string | null;
  is_dormant: number;
}

export type ChannelMode = 'youtube' | 'plex_247' | 'jellyfin_247' | 'youtube_live';
export type ScoutRecency = 'auto' | 'hour' | 'today' | 'week' | 'month' | 'any';

export interface TvChannelRow {
  id: number;
  channel_number: number;
  name: string;
  logo_url: string | null;
  post_prime_source:
    | 'off'
    | 'library_genre'
    | 'playlist'
    | 'plex_library_genre'
    | 'plex_playlist'
    | 'yt_longform';
  post_prime_config: string;
  post_prime_start: string;
  allow_movie_overrun: number;
  enabled: number;
  rewrite_titles: number;
  loop_pool: number;
  repeat_cooldown_hours: number;
  broadcast_start_hour: string | null;
  broadcast_end_hour: string | null;
  channel_mode: ChannelMode;
  channel_mode_config: string;
  show_bible: string | null;
  channel_tempo: ChannelTempo;
  max_video_age_hours: number | null;
  expires_at: string | null;
  scout_topic: string | null;
  overnight_scout_enabled: number;
  overnight_scout_auto_apply: number;
  scout_recency: ScoutRecency;
}

export interface DaypartRow {
  id: number;
  tv_channel_id: number;
  name: string;
  start_time: string;
  end_time: string;
  min_duration_sec: number;
  max_duration_sec: number;
  min_vote_ratio: number;
}

export interface VideoRow {
  yt_video_id: string;
  youtube_source_id: number;
  title: string;
  epg_title: string | null;
  description: string | null;
  thumbnail_url: string | null;
  duration_sec: number;
  published_at: string;
  ryd_ratio: number | null;
  like_view_ratio: number | null;
  bouncer_status: 'ok' | 'graveyard' | 'blocked';
  last_aired_at: string | null;
}

export interface ScheduleSlotRow {
  id: number;
  tv_channel_id: number;
  item_type: 'youtube' | 'youtube_live' | 'jellyfin_movie' | 'plex_movie' | 'maintenance';
  external_id: string;
  title: string;
  description: string | null;
  thumbnail_url: string | null;
  start_time: string;
  end_time: string;
  duration_sec: number;
}

export interface TuneEventRow {
  id: number;
  tv_channel_id: number;
  started_at: string;
  ended_at: string;
  duration_sec: number;
  is_surf_flip: number;
  yt_video_id: string | null;
  youtube_source_id: number | null;
}

export interface ChannelVideoFilterRow {
  tv_channel_id: number;
  yt_video_id: string;
  decision: 'allow' | 'reject';
  reason: string | null;
  evaluated_at: string;
}

export interface DirectorDraftRow {
  id: number;
  kind: DirectorDraftKind;
  status: 'pending' | 'applied' | 'discarded';
  director_memo: string;
  proposal_json: string;
  created_at: string;
  applied_at: string | null;
}

export type AcquisitionMediaKind = 'tv_season' | 'movie';
export type AcquisitionStatus =
  | 'planned'
  | 'searching'
  | 'downloading'
  | 'transferring'
  | 'indexing'
  | 'ready'
  | 'stalled'
  | 'cancelled';

export interface AcquisitionRow {
  id: number;
  media_kind: AcquisitionMediaKind;
  tv_channel_id: number | null;
  title: string;
  year: number | null;
  external_id: number;
  season_number: number;
  arr_item_id: number | null;
  status: AcquisitionStatus;
  indexer_id: number | null;
  indexer_name: string | null;
  release_guid: string | null;
  release_title: string | null;
  seeders: number | null;
  size_bytes: number;
  episode_count: number;
  episode_file_count: number;
  copyarr_job_state: string | null;
  plex_rating_key: string | null;
  rationale: string | null;
  last_error: string | null;
  requested_at: string;
  grabbed_at: string | null;
  copyarr_done_at: string | null;
  ready_at: string | null;
  updated_at: string;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function ensureColumn(db: DB, table: string, column: string, definition: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

/**
 * Idempotent schema migrations for existing SQLite databases.
 */
function runMigrations(db: DB): void {
  // youtube_sources hygiene metadata + Phase 1 playlist/priority fields
  ensureColumn(db, 'youtube_sources', 'uploads_per_month', 'REAL DEFAULT 0');
  ensureColumn(db, 'youtube_sources', 'avg_duration_sec', 'INTEGER DEFAULT 0');
  ensureColumn(db, 'youtube_sources', 'last_upload_at', 'DATETIME');
  ensureColumn(db, 'youtube_sources', 'is_dormant', 'INTEGER DEFAULT 0');
  ensureColumn(db, 'youtube_sources', 'source_type', "TEXT DEFAULT 'channel'");
  ensureColumn(db, 'youtube_sources', 'poll_priority', "TEXT DEFAULT 'normal'");

  // tv_channels curation, loop/broadcast rules & Phase 1 Show Bible / Tempo / Scout metadata
  ensureColumn(db, 'tv_channels', 'rewrite_titles', 'INTEGER DEFAULT 0');
  ensureColumn(db, 'tv_channels', 'loop_pool', 'INTEGER DEFAULT 1');
  ensureColumn(db, 'tv_channels', 'repeat_cooldown_hours', 'INTEGER DEFAULT 24');
  ensureColumn(db, 'tv_channels', 'broadcast_start_hour', 'TEXT');
  ensureColumn(db, 'tv_channels', 'broadcast_end_hour', 'TEXT');
  ensureColumn(db, 'tv_channels', 'channel_mode', "TEXT DEFAULT 'youtube'");
  ensureColumn(db, 'tv_channels', 'channel_mode_config', "TEXT DEFAULT '{}'");
  ensureColumn(db, 'tv_channels', 'show_bible', 'TEXT');
  ensureColumn(db, 'tv_channels', 'channel_tempo', "TEXT DEFAULT 'evergreen'");
  ensureColumn(db, 'tv_channels', 'max_video_age_hours', 'INTEGER');
  ensureColumn(db, 'tv_channels', 'expires_at', 'DATETIME');
  ensureColumn(db, 'tv_channels', 'scout_topic', 'TEXT');
  ensureColumn(db, 'tv_channels', 'overnight_scout_enabled', 'INTEGER DEFAULT 0');
  ensureColumn(db, 'tv_channels', 'overnight_scout_auto_apply', 'INTEGER DEFAULT 0');
  ensureColumn(db, 'tv_channels', 'scout_recency', "TEXT DEFAULT 'auto'");

  // videos epg_title (keep `title` as the immutable original YouTube title)
  ensureColumn(db, 'videos', 'epg_title', 'TEXT');

  // tune_events creator/video attribution groundwork
  ensureColumn(db, 'tune_events', 'yt_video_id', 'TEXT');
  ensureColumn(db, 'tune_events', 'youtube_source_id', 'INTEGER');
}

export function openDatabase(dbPath: string): DB {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');

  const schemaPath = path.join(__dirname, 'schema.sql');
  const schemaSql = fs.readFileSync(schemaPath, 'utf8').replace(/^\s*PRAGMA\s+foreign_keys\s*=\s*ON\s*;/im, '');
  db.transaction(() => {
    db.exec(schemaSql);
    runMigrations(db);
  })();
  return db;
}
