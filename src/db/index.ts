import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

export type DB = Database.Database;

export interface YoutubeSourceRow {
  id: number;
  yt_channel_id: string;
  name: string;
  rss_url: string;
  last_polled_at: string | null;
  enabled: number;
  uploads_per_month: number;
  avg_duration_sec: number;
  last_upload_at: string | null;
  is_dormant: number;
}

export type ChannelMode = 'youtube' | 'plex_247' | 'jellyfin_247' | 'youtube_live';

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
}

export interface DirectorDraftRow {
  id: number;
  kind: 'initial_lineup' | 'ratings_review';
  status: 'pending' | 'applied' | 'discarded';
  director_memo: string;
  proposal_json: string;
  created_at: string;
  applied_at: string | null;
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
  // youtube_sources hygiene metadata
  ensureColumn(db, 'youtube_sources', 'uploads_per_month', 'REAL DEFAULT 0');
  ensureColumn(db, 'youtube_sources', 'avg_duration_sec', 'INTEGER DEFAULT 0');
  ensureColumn(db, 'youtube_sources', 'last_upload_at', 'DATETIME');
  ensureColumn(db, 'youtube_sources', 'is_dormant', 'INTEGER DEFAULT 0');

  // tv_channels curation & loop/broadcast rules
  ensureColumn(db, 'tv_channels', 'rewrite_titles', 'INTEGER DEFAULT 0');
  ensureColumn(db, 'tv_channels', 'loop_pool', 'INTEGER DEFAULT 1');
  ensureColumn(db, 'tv_channels', 'repeat_cooldown_hours', 'INTEGER DEFAULT 24');
  ensureColumn(db, 'tv_channels', 'broadcast_start_hour', 'TEXT');
  ensureColumn(db, 'tv_channels', 'broadcast_end_hour', 'TEXT');
  ensureColumn(db, 'tv_channels', 'channel_mode', "TEXT DEFAULT 'youtube'");
  ensureColumn(db, 'tv_channels', 'channel_mode_config', "TEXT DEFAULT '{}'");

  // videos epg_title (keep `title` as the immutable original YouTube title)
  ensureColumn(db, 'videos', 'epg_title', 'TEXT');
}

export function openDatabase(dbPath: string): DB {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');

  const schemaPath = path.join(__dirname, 'schema.sql');
  const schemaSql = fs.readFileSync(schemaPath, 'utf8');
  db.exec(schemaSql);
  runMigrations(db);
  return db;
}
