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
}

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
  item_type: 'youtube' | 'jellyfin_movie' | 'plex_movie' | 'maintenance';
  external_id: string;
  title: string;
  description: string | null;
  thumbnail_url: string | null;
  start_time: string;
  end_time: string;
  duration_sec: number;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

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
  return db;
}
