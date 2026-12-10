import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import {
  openDatabase,
  type ScheduleSlotRow,
  type TuneEventRow,
  type VideoRow,
  type YoutubeSourceRow,
} from '../src/db/index.js';
import { isYoutubeShort, pollAllSources, pollSource } from '../src/services/youtube.js';
import { rebuildAllSchedules } from '../src/services/scheduler.js';
import { recordTuneEvent } from '../src/services/streamer.js';
import { generateM3u, generateXmltv } from '../src/services/epg.js';

describe('Milestone 1: Ingest Hygiene, Channel Rules & Watch-Time Logging', () => {
  it('migrates an existing pre-M1 SQLite DB cleanly and is idempotent on re-run', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowtube-m1-mig-'));
    const dbPath = path.join(tmpDir, 'legacy.db');

    // Create a pre-Milestone 1 database without any M1 columns or tune_events table
    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE youtube_sources (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        yt_channel_id TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        rss_url TEXT NOT NULL,
        last_polled_at DATETIME,
        enabled INTEGER DEFAULT 1
      );
      CREATE TABLE tv_channels (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        channel_number INTEGER UNIQUE NOT NULL,
        name TEXT NOT NULL,
        logo_url TEXT,
        post_prime_source TEXT DEFAULT 'off',
        post_prime_config TEXT DEFAULT '{}',
        post_prime_start TEXT DEFAULT '22:30',
        allow_movie_overrun INTEGER DEFAULT 1,
        enabled INTEGER DEFAULT 1
      );
      CREATE TABLE channel_source_map (tv_channel_id INTEGER NOT NULL, youtube_source_id INTEGER NOT NULL, PRIMARY KEY (tv_channel_id, youtube_source_id));
      CREATE TABLE dayparts (id INTEGER PRIMARY KEY AUTOINCREMENT, tv_channel_id INTEGER NOT NULL, name TEXT NOT NULL, start_time TEXT NOT NULL, end_time TEXT NOT NULL, min_duration_sec INTEGER DEFAULT 0, max_duration_sec INTEGER DEFAULT 0, min_vote_ratio REAL DEFAULT 0.0);
      CREATE TABLE videos (
        yt_video_id TEXT PRIMARY KEY,
        youtube_source_id INTEGER NOT NULL,
        title TEXT NOT NULL,
        description TEXT,
        thumbnail_url TEXT,
        duration_sec INTEGER NOT NULL,
        published_at DATETIME NOT NULL,
        ryd_ratio REAL,
        like_view_ratio REAL,
        bouncer_status TEXT DEFAULT 'ok',
        last_aired_at DATETIME
      );
      CREATE TABLE schedule_slots (id INTEGER PRIMARY KEY AUTOINCREMENT, tv_channel_id INTEGER NOT NULL, item_type TEXT NOT NULL, external_id TEXT NOT NULL, title TEXT NOT NULL, description TEXT, thumbnail_url TEXT, start_time DATETIME NOT NULL, end_time DATETIME NOT NULL, duration_sec INTEGER NOT NULL);
    `);
    legacy
      .prepare(
        "INSERT INTO youtube_sources (yt_channel_id, name, rss_url) VALUES ('UCLEGACY0000000000000001', 'LegacySrc', 'https://example.com/rss')",
      )
      .run();
    legacy.prepare("INSERT INTO tv_channels (channel_number, name) VALUES (101, 'LegacyNet')").run();
    legacy
      .prepare(
        "INSERT INTO videos (yt_video_id, youtube_source_id, title, duration_sec, published_at) VALUES ('legVid1', 1, 'Original Legacy Title', 900, '2026-11-01T00:00:00Z')",
      )
      .run();
    legacy.close();

    // Run openDatabase TWICE to prove migration succeeds and is idempotent
    const db1 = openDatabase(dbPath);
    db1.close();
    const db2 = openDatabase(dbPath);

    const srcCols = (db2.prepare('PRAGMA table_info(youtube_sources)').all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    expect(srcCols).toEqual(
      expect.arrayContaining(['uploads_per_month', 'avg_duration_sec', 'last_upload_at', 'is_dormant']),
    );

    const chCols = (db2.prepare('PRAGMA table_info(tv_channels)').all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    expect(chCols).toEqual(
      expect.arrayContaining([
        'rewrite_titles',
        'loop_pool',
        'repeat_cooldown_hours',
        'broadcast_start_hour',
        'broadcast_end_hour',
      ]),
    );

    const vidCols = (db2.prepare('PRAGMA table_info(videos)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(vidCols).toContain('epg_title');
    expect(vidCols).not.toContain('original_title');

    // tune_events table + index exist
    const tuneTable = db2
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='tune_events'")
      .get();
    expect(tuneTable).toBeDefined();

    // Pre-existing data preserved without loss
    const legacyVid = db2.prepare("SELECT * FROM videos WHERE yt_video_id = 'legVid1'").get() as VideoRow;
    expect(legacyVid.title).toBe('Original Legacy Title');
    expect(legacyVid.epg_title).toBeNull();

    db2.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }, 15_000);

  it('rejects YouTube Shorts at ingest via HEAD 200 vs 303 and keeps title immutable with epg_title fallback', async () => {
    const db = openDatabase(':memory:');
    db.prepare(
      "INSERT INTO youtube_sources (yt_channel_id, name, rss_url) VALUES ('UC1111111111111111111111', 'TechChan', 'https://www.youtube.com/feeds/videos.xml?channel_id=UC1111111111111111111111')",
    ).run();
    const source = db.prepare('SELECT * FROM youtube_sources WHERE id = 1').get() as YoutubeSourceRow;

    const now = new Date('2026-12-10T12:00:00Z');
    const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/">
        <title>TechChan</title>
        <entry>
          <yt:videoId>shortVid001</yt:videoId>
          <title>CRAZY 30s Hack #shorts</title>
          <published>2026-12-09T10:00:00Z</published>
          <media:group><media:description>Short clip</media:description></media:group>
        </entry>
        <entry>
          <yt:videoId>fullVid0001</yt:videoId>
          <title>INSANE GPU Teardown!! You Won't Believe #1</title>
          <published>2026-12-08T10:00:00Z</published>
          <media:group><media:description>Full teardown</media:description></media:group>
        </entry>
      </feed>`;

    const mockFetch = (async (url: string, init?: RequestInit) => {
      if (url.includes('/feeds/videos.xml')) {
        return { ok: true, status: 200, text: async () => rssXml };
      }
      if (url.includes('/shorts/shortVid001') && init?.method === 'HEAD') {
        return { ok: true, status: 200 }; // 200 = Short
      }
      if (url.includes('/shorts/fullVid0001') && init?.method === 'HEAD') {
        return { ok: false, status: 303 }; // 303 = regular video
      }
      if (url.includes('/watch?v=shortVid001')) {
        return { ok: true, status: 200, text: async () => '"lengthSeconds":"35"' };
      }
      if (url.includes('/watch?v=fullVid0001')) {
        return { ok: true, status: 200, text: async () => '"lengthSeconds":"1200"' };
      }
      if (url.includes('returnyoutubedislikeapi.com')) {
        return { ok: true, status: 200, json: async () => ({ likes: 950, dislikes: 50, viewCount: 20000 }) };
      }
      return { ok: false, status: 404, text: async () => '' };
    }) as unknown as typeof fetch;

    expect(await isYoutubeShort('shortVid001', 35, '', mockFetch)).toBe(true);
    expect(await isYoutubeShort('fullVid0001', 1200, '', mockFetch)).toBe(false);

    const pollRes = await pollSource(db, source, mockFetch, now);
    expect(pollRes.fetched).toBe(2);
    expect(pollRes.skippedShorts).toBe(1);
    expect(pollRes.added).toBe(1);

    // Short must NOT be in videos table
    expect(db.prepare("SELECT * FROM videos WHERE yt_video_id = 'shortVid001'").get()).toBeUndefined();

    // Full video preserves immutable `title` and leaves `epg_title` NULL
    const video = db.prepare("SELECT * FROM videos WHERE yt_video_id = 'fullVid0001'").get() as VideoRow;
    expect(video.title).toBe("INSANE GPU Teardown!! You Won't Believe #1");
    expect(video.epg_title).toBeNull();

    // Subscription hygiene metrics populated
    const updatedSource = db.prepare('SELECT * FROM youtube_sources WHERE id = 1').get() as YoutubeSourceRow;
    expect(updatedSource.avg_duration_sec).toBe(1200);
    expect(updatedSource.uploads_per_month).toBeGreaterThan(0);
    expect(updatedSource.is_dormant).toBe(0);

    // Verify EPG falls back to `title` when `epg_title` is null, and uses `epg_title` when set
    db.prepare("INSERT INTO tv_channels (channel_number, name) VALUES (101, 'Tech')").run();
    db.prepare('INSERT INTO channel_source_map (tv_channel_id, youtube_source_id) VALUES (1, 1)').run();
    await rebuildAllSchedules(db, { now, horizonHours: 2 });

    const xmlBefore = generateXmltv(db);
    expect(xmlBefore).toContain("INSANE GPU Teardown!! You Won&apos;t Believe #1");
    expect(xmlBefore).not.toContain('shortVid001');
    expect(generateM3u(db, 'http://tower:8484')).toContain('http://tower:8484/stream/1');

    // Set epg_title without mutating immutable title; verify gating behind rewrite_titles
    db.prepare("UPDATE videos SET epg_title = 'GPU Teardown (Part 1)' WHERE yt_video_id = 'fullVid0001'").run();
    // With rewrite_titles = 0, EPG still uses original title
    await rebuildAllSchedules(db, { now, horizonHours: 2 });
    expect(generateXmltv(db)).toContain("INSANE GPU Teardown!! You Won&apos;t Believe #1");

    // With rewrite_titles = 1, EPG uses epg_title while videos.title stays immutable
    db.prepare('UPDATE tv_channels SET rewrite_titles = 1 WHERE id = 1').run();
    await rebuildAllSchedules(db, { now, horizonHours: 2 });
    const xmlAfter = generateXmltv(db);
    expect(xmlAfter).toContain('<title lang="en">GPU Teardown (Part 1)</title>');
    const stillOriginal = db.prepare("SELECT title FROM videos WHERE yt_video_id = 'fullVid0001'").get() as {
      title: string;
    };
    expect(stillOriginal.title).toBe("INSANE GPU Teardown!! You Won't Believe #1");

    db.close();
  });

  it('flags dormant subscriptions (>180d) and backs off polling in pollAllSources', async () => {
    const db = openDatabase(':memory:');
    const now = new Date('2026-12-10T12:00:00Z');
    db.prepare(
      `INSERT INTO youtube_sources (yt_channel_id, name, rss_url, last_polled_at, last_upload_at, is_dormant)
       VALUES ('UC2222222222222222222222', 'DormantChan', 'https://example.com/rss', '2026-12-09T12:00:00Z', '2025-01-01T00:00:00Z', 1)`,
    ).run();

    let fetchCalled = false;
    const mockFetch = (async () => {
      fetchCalled = true;
      return { ok: true, status: 200, text: async () => '' };
    }) as unknown as typeof fetch;

    const res = await pollAllSources(db, mockFetch, { now });
    expect(res.skippedDormant).toBe(1);
    expect(res.polled).toBe(0);
    expect(fetchCalled).toBe(false);
    db.close();
  });

  it('handles overnight broadcast windows (20:00-02:00) and loop_pool=0 cooldown cleanly', async () => {
    const db = openDatabase(':memory:');
    db.prepare(
      "INSERT INTO youtube_sources (yt_channel_id, name, rss_url) VALUES ('UC3333333333333333333333', 'Podcast', 'https://example.com')",
    ).run();

    // Late-night Talkshow: overnight 20:00 -> 02:00, loop_pool=0, cooldown=24h
    db.prepare(
      `INSERT INTO tv_channels (channel_number, name, loop_pool, repeat_cooldown_hours, broadcast_start_hour, broadcast_end_hour)
       VALUES (201, 'Talkshow', 0, 24, '20:00', '02:00')`,
    ).run();
    db.prepare('INSERT INTO channel_source_map (tv_channel_id, youtube_source_id) VALUES (1, 1)').run();
    db.prepare(
      `INSERT INTO videos (yt_video_id, youtube_source_id, title, duration_sec, published_at, bouncer_status)
       VALUES ('wan_ep1', 1, 'WAN Show Ep 1', 10800, '2026-12-08T00:00:00Z', 'ok')`,
    ).run();
    db.prepare(
      `INSERT INTO videos (yt_video_id, youtube_source_id, title, duration_sec, published_at, bouncer_status)
       VALUES ('wan_ep2', 1, 'WAN Show Ep 2', 10800, '2026-12-07T00:00:00Z', 'ok')`,
    ).run();

    // Start at 18:00 (2h before 20:00 broadcast start) and schedule 10h through 04:00
    const start = new Date();
    start.setHours(18, 0, 0, 0);

    await rebuildAllSchedules(db, { now: start, horizonHours: 10 });
    const slots = db
      .prepare('SELECT * FROM schedule_slots WHERE tv_channel_id = 1 ORDER BY start_time ASC')
      .all() as ScheduleSlotRow[];

    // 18:00-20:00 Off Air
    expect(slots[0].external_id).toBe('off_air');
    expect(new Date(slots[0].end_time).getHours()).toBe(20);
    // 20:00-23:00 Ep 1
    expect(slots[1].item_type).toBe('youtube');
    expect(new Date(slots[1].start_time).getHours()).toBe(20);
    expect(new Date(slots[1].end_time).getHours()).toBe(23);
    // 23:00-02:00 Ep 2 (crosses midnight!)
    expect(slots[2].item_type).toBe('youtube');
    expect(new Date(slots[2].start_time).getHours()).toBe(23);
    expect(new Date(slots[2].end_time).getHours()).toBe(2);
    // 02:00+ Off Air again (window ended at 02:00)
    expect(slots[3].external_id).toBe('off_air');
    expect(new Date(slots[3].start_time).getHours()).toBe(2);

    db.close();
  });

  it('records tune_events with duration_sec and flags surf flips under 15s', () => {
    const db = openDatabase(':memory:');
    db.prepare("INSERT INTO tv_channels (channel_number, name) VALUES (101, 'Tech')").run();

    const t0 = new Date('2026-12-10T12:00:00Z');
    const flipEnd = new Date('2026-12-10T12:00:08Z'); // 8s surf flip
    const watchEnd = new Date('2026-12-10T12:12:30Z'); // 750s real watch

    const flip = recordTuneEvent(db, 1, t0, flipEnd);
    const watch = recordTuneEvent(db, 1, t0, watchEnd);

    expect(flip).toEqual({ durationSec: 8, isSurfFlip: true });
    expect(watch).toEqual({ durationSec: 750, isSurfFlip: false });

    const rows = db.prepare('SELECT * FROM tune_events ORDER BY id ASC').all() as TuneEventRow[];
    expect(rows).toHaveLength(2);
    expect(rows[0].duration_sec).toBe(8);
    expect(rows[0].is_surf_flip).toBe(1);
    expect(rows[1].duration_sec).toBe(750);
    expect(rows[1].is_surf_flip).toBe(0);

    db.close();
  });
});
