import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import {
  openDatabase,
  type ChannelVideoFilterRow,
  type ScheduleSlotRow,
  type TuneEventRow,
  type TvChannelRow,
  type VideoRow,
  type YoutubeSourceRow,
} from '../src/db/index.js';
import { updateSettings } from '../src/services/settings.js';
import {
  buildRssUrl,
  fetchChannelPlaylists,
  fetchRecentRssTitles,
  makePlaylistSourceKey,
  parseChannelPlaylistsHtml,
  parsePlaylistSourceKey,
  parseVideoSearchHtml,
  pollAllSources,
  pollSource,
  searchYoutubeVideos,
  upsertSources,
  YT_SEARCH_SP,
} from '../src/services/youtube.js';
import { evaluatePendingChannelFilters } from '../src/services/topicFilter.js';
import { rebuildAllSchedules, rebuildChannelSchedule } from '../src/services/scheduler.js';
import {
  applyDirectorDraft,
  applyScoutChannelDraft,
  isOvernightScoutDue,
  runOvernightScoutCheck,
  scoutChannelNow,
} from '../src/services/director.js';
import { generateXmltv } from '../src/services/epg.js';
import { recordTuneEvent, resolveSlotTuneContext } from '../src/services/streamer.js';
import { buildServer } from '../src/index.js';

function makeVideoSearchHtml(
  items: Array<{
    videoId: string;
    title: string;
    channelId: string;
    channelName: string;
    durationText?: string;
    publishedText?: string;
    isShort?: boolean;
  }>,
): string {
  const data = {
    contents: {
      twoColumnSearchResultsRenderer: {
        primaryContents: {
          sectionListRenderer: {
            contents: [
              {
                itemSectionRenderer: {
                  contents: items.map((it) => ({
                    videoRenderer: {
                      videoId: it.videoId,
                      title: { runs: [{ text: it.title }] },
                      ownerText: {
                        runs: [
                          {
                            text: it.channelName,
                            navigationEndpoint: {
                              browseEndpoint: { browseId: it.channelId },
                            },
                          },
                        ],
                      },
                      lengthText: it.durationText ? { simpleText: it.durationText } : undefined,
                      publishedTimeText: it.publishedText ? { simpleText: it.publishedText } : undefined,
                      navigationEndpoint: it.isShort ? { reelWatchEndpoint: { videoId: it.videoId } } : undefined,
                    },
                  })),
                },
              },
            ],
          },
        },
      },
    },
  };
  return `<html><script>var ytInitialData = ${JSON.stringify(data)};</script></html>`;
}

function makeRssXml(feedTitle: string, entries: Array<{ id: string; title: string; published: string }>): string {
  const entryXml = entries
    .map(
      (e) => `
      <entry>
        <yt:videoId>${e.id}</yt:videoId>
        <title>${e.title}</title>
        <published>${e.published}</published>
        <media:group>
          <media:description>Episode ${e.title}</media:description>
          <media:thumbnail url="https://i.ytimg.com/vi/${e.id}/hqdefault.jpg" />
        </media:group>
      </entry>`,
    )
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
    <feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/">
      <title>${feedTitle}</title>
      ${entryXml}
    </feed>`;
}

describe('Phase 1: Scout a Channel, Show Bible Filtering, Tempo & Tune-In Banner', () => {
  it('1. migrates an existing pre-Phase-1 SQLite DB cleanly and idempotently while preserving data', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowtube-p1-mig-'));
    const dbPath = path.join(tmpDir, 'pre-phase1.db');

    try {
      const legacy = new Database(dbPath);
      legacy.exec(`
        CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP);
        CREATE TABLE youtube_sources (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          yt_channel_id TEXT UNIQUE NOT NULL,
          name TEXT NOT NULL,
          rss_url TEXT NOT NULL,
          last_polled_at DATETIME,
          enabled INTEGER DEFAULT 1,
          uploads_per_month REAL DEFAULT 0,
          avg_duration_sec INTEGER DEFAULT 0,
          last_upload_at DATETIME,
          is_dormant INTEGER DEFAULT 0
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
          enabled INTEGER DEFAULT 1,
          rewrite_titles INTEGER DEFAULT 0,
          loop_pool INTEGER DEFAULT 1,
          repeat_cooldown_hours INTEGER DEFAULT 24,
          broadcast_start_hour TEXT,
          broadcast_end_hour TEXT,
          channel_mode TEXT DEFAULT 'youtube',
          channel_mode_config TEXT DEFAULT '{}'
        );
        CREATE TABLE channel_source_map (tv_channel_id INTEGER NOT NULL, youtube_source_id INTEGER NOT NULL, PRIMARY KEY (tv_channel_id, youtube_source_id));
        CREATE TABLE dayparts (id INTEGER PRIMARY KEY AUTOINCREMENT, tv_channel_id INTEGER NOT NULL, name TEXT NOT NULL, start_time TEXT NOT NULL, end_time TEXT NOT NULL, min_duration_sec INTEGER DEFAULT 0, max_duration_sec INTEGER DEFAULT 0, min_vote_ratio REAL DEFAULT 0.0);
        CREATE TABLE videos (
          yt_video_id TEXT PRIMARY KEY,
          youtube_source_id INTEGER NOT NULL,
          title TEXT NOT NULL,
          epg_title TEXT,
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
        CREATE TABLE tune_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          tv_channel_id INTEGER NOT NULL,
          started_at DATETIME NOT NULL,
          ended_at DATETIME NOT NULL,
          duration_sec INTEGER NOT NULL,
          is_surf_flip INTEGER DEFAULT 0
        );
        CREATE TABLE director_drafts (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          kind TEXT NOT NULL DEFAULT 'initial_lineup',
          status TEXT NOT NULL DEFAULT 'pending',
          director_memo TEXT NOT NULL DEFAULT '',
          proposal_json TEXT NOT NULL,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          applied_at DATETIME
        );
      `);
      legacy
        .prepare(
          "INSERT INTO youtube_sources (yt_channel_id, name, rss_url) VALUES ('UCLEGACY1111111111111111', 'LegacyChannel', 'https://example.com/rss')",
        )
        .run();
      legacy.prepare("INSERT INTO tv_channels (channel_number, name) VALUES (12, 'Retro Tech')").run();
      legacy
        .prepare(
          "INSERT INTO tune_events (tv_channel_id, started_at, ended_at, duration_sec, is_surf_flip) VALUES (1, '2026-12-01T12:00:00Z', '2026-12-01T12:10:00Z', 600, 0)",
        )
        .run();
      legacy.close();

      // Run openDatabase twice to verify idempotency
      const db1 = openDatabase(dbPath);
      db1.close();
      const db2 = openDatabase(dbPath);

      const srcCols = (db2.prepare('PRAGMA table_info(youtube_sources)').all() as Array<{ name: string }>).map(
        (c) => c.name,
      );
      expect(srcCols).toEqual(expect.arrayContaining(['source_type', 'poll_priority']));

      const chCols = (db2.prepare('PRAGMA table_info(tv_channels)').all() as Array<{ name: string }>).map(
        (c) => c.name,
      );
      expect(chCols).toEqual(
        expect.arrayContaining([
          'show_bible',
          'channel_tempo',
          'max_video_age_hours',
          'expires_at',
          'scout_topic',
          'overnight_scout_enabled',
        ]),
      );

      const tuneCols = (db2.prepare('PRAGMA table_info(tune_events)').all() as Array<{ name: string }>).map(
        (c) => c.name,
      );
      expect(tuneCols).toEqual(expect.arrayContaining(['yt_video_id', 'youtube_source_id']));

      const filterTable = db2
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'channel_video_filters'")
        .get() as { name: string } | undefined;
      expect(filterTable?.name).toBe('channel_video_filters');

      // Existing data preserved
      const preservedCh = db2.prepare('SELECT * FROM tv_channels WHERE id = 1').get() as TvChannelRow;
      expect(preservedCh.name).toBe('Retro Tech');
      expect(preservedCh.channel_tempo).toBe('evergreen');
      expect(preservedCh.overnight_scout_enabled).toBe(0);

      const preservedSrc = db2.prepare('SELECT * FROM youtube_sources WHERE id = 1').get() as YoutubeSourceRow;
      expect(preservedSrc.source_type).toBe('channel');
      expect(preservedSrc.poll_priority).toBe('normal');

      db2.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15_000);

  it('2. parses playlist feeds, searchYoutubeVideos (excluding Shorts), and both gridPlaylistRenderer & lockupViewModel playlists', async () => {
    const key = makePlaylistSourceKey('PLmotoTrip123456');
    expect(key).toBe('playlist:PLmotoTrip123456');
    expect(parsePlaylistSourceKey(key)).toBe('PLmotoTrip123456');
    expect(buildRssUrl(key)).toBe('https://www.youtube.com/feeds/videos.xml?playlist_id=PLmotoTrip123456');
    expect(buildRssUrl('UC_CHANNEL_12345678901234')).toBe(
      'https://www.youtube.com/feeds/videos.xml?channel_id=UC_CHANNEL_12345678901234',
    );

    const searchHtml = makeVideoSearchHtml([
      {
        videoId: 'vidMoto0001',
        title: 'Crossing Patagonia on a Tenere 700',
        channelId: 'UCMOTO111111111111111111',
        channelName: 'Dusty Trails Moto',
        durationText: '28:14',
        publishedText: '2 days ago',
      },
      {
        videoId: 'shortClip99',
        title: 'Quick Bike Rev #shorts',
        channelId: 'UCMOTO111111111111111111',
        channelName: 'Dusty Trails Moto',
        isShort: true,
      },
    ]);

    const parsedSearch = parseVideoSearchHtml(searchHtml);
    expect(parsedSearch).toHaveLength(1);
    expect(parsedSearch[0]).toMatchObject({
      ytVideoId: 'vidMoto0001',
      title: 'Crossing Patagonia on a Tenere 700',
      channelId: 'UCMOTO111111111111111111',
      channelName: 'Dusty Trails Moto',
      durationText: '28:14',
      publishedText: '2 days ago',
    });

    let requestedSearchUrl = '';
    const mockSearchFetch = (async (url: string) => {
      requestedSearchUrl = url;
      return { ok: true, status: 200, text: async () => searchHtml };
    }) as unknown as typeof fetch;
    const searched = await searchYoutubeVideos('motorcycle overland', {
      recency: 'week',
      fetchFn: mockSearchFetch,
    });
    expect(requestedSearchUrl).toContain(`sp=${YT_SEARCH_SP.WEEK}`);
    expect(searched).toHaveLength(1);

    // Modern lockupViewModel + legacy gridPlaylistRenderer HTML fixture
    const playlistData = {
      contents: {
        twoColumnBrowseResultsRenderer: {
          tabs: [
            {
              tabRenderer: {
                content: {
                  sectionListRenderer: {
                    contents: [
                      {
                        gridPlaylistRenderer: {
                          playlistId: 'PLlegacyTrip0001',
                          title: { simpleText: 'Alaska Backcountry' },
                          videoCountShortText: { simpleText: '14' },
                        },
                      },
                      {
                        lockupViewModel: {
                          contentType: 'LOCKUP_CONTENT_TYPE_PLAYLIST',
                          contentId: 'VLPLmodernTrip0002',
                          metadata: {
                            lockupMetadataViewModel: {
                              title: { content: 'Pamir Highway 2026' },
                            },
                          },
                          contentImage: {
                            collectionThumbnailViewModel: {
                              primaryThumbnail: {
                                thumbnailViewModel: {
                                  overlays: [
                                    {
                                      thumbnailOverlayBadgeViewModel: {
                                        thumbnailBadges: [
                                          { thumbnailBadgeViewModel: { text: '23 videos' } },
                                        ],
                                      },
                                    },
                                  ],
                                },
                              },
                            },
                          },
                        },
                      },
                    ],
                  },
                },
              },
            },
          ],
        },
      },
    };
    const plHtml = `<html><script>var ytInitialData = ${JSON.stringify(playlistData)};</script></html>`;
    const playlists = parseChannelPlaylistsHtml(plHtml);
    expect(playlists).toEqual([
      { playlistId: 'PLlegacyTrip0001', title: 'Alaska Backcountry', videoCount: 14 },
      { playlistId: 'PLmodernTrip0002', title: 'Pamir Highway 2026', videoCount: 23 },
    ]);

    const fetchedPls = await fetchChannelPlaylists('UCMOTO111111111111111111', {
      fetchFn: (async () => ({ ok: true, status: 200, text: async () => plHtml })) as unknown as typeof fetch,
    });
    expect(fetchedPls).toHaveLength(2);

    // Poll a playlist RSS source into SQLite and preview RSS titles without mutating DB
    const db = openDatabase(':memory:');
    upsertSources(db, [
      {
        ytChannelId: key,
        name: 'Dusty Trails — Patagonia Trip',
        rssUrl: buildRssUrl(key),
        sourceType: 'playlist',
        pollPriority: 'normal',
      },
    ]);
    const srcRow = db.prepare('SELECT * FROM youtube_sources WHERE id = 1').get() as YoutubeSourceRow;
    expect(srcRow.source_type).toBe('playlist');

    const rssXml = makeRssXml('Patagonia Trip', [
      { id: 'plVideo00001', title: 'Day 1: Ushuaia Bound', published: '2026-12-01T10:00:00Z' },
      { id: 'plShort00002', title: 'Bike Check #shorts', published: '2026-12-02T10:00:00Z' },
    ]);

    const mockPollFetch = (async (url: string, init?: RequestInit) => {
      if (url.includes('playlist_id=')) {
        return { ok: true, status: 200, text: async () => rssXml };
      }
      if (url.includes('/shorts/plShort00002') && init?.method === 'HEAD') {
        return { ok: true, status: 200 };
      }
      if (url.includes('/shorts/plVideo00001') && init?.method === 'HEAD') {
        return { ok: false, status: 303 };
      }
      if (url.includes('watch?v=plVideo00001')) {
        return { ok: true, status: 200, text: async () => '"lengthSeconds":"1200"' };
      }
      if (url.includes('watch?v=plShort00002')) {
        return { ok: true, status: 200, text: async () => '"lengthSeconds":"42"' };
      }
      if (url.includes('returnyoutubedislikeapi')) {
        return { ok: true, status: 200, json: async () => ({ likes: 500, dislikes: 5 }) };
      }
      return { ok: false, status: 404 };
    }) as unknown as typeof fetch;

    const preview = await fetchRecentRssTitles(srcRow.rss_url, 15, mockPollFetch);
    expect(preview.items).toHaveLength(2);
    expect((db.prepare('SELECT COUNT(*) as c FROM videos').get() as { c: number }).c).toBe(0);

    const pollRes = await pollSource(db, srcRow, mockPollFetch, new Date('2026-12-05T12:00:00Z'));
    expect(pollRes.fetched).toBe(2);
    expect(pollRes.added).toBe(1);
    expect(pollRes.skippedShorts).toBe(1);
    expect(pollRes.addedVideoIds).toEqual(['plVideo00001']);

    db.close();
  });

  it('3. isolates Show Bible rejections in channel_video_filters without touching videos.bouncer_status or other channels', async () => {
    const db = openDatabase(':memory:');
    updateSettings(db, { llm_provider: 'openai', llm_api_key: 'test-key' });

    db.prepare(
      "INSERT INTO youtube_sources (yt_channel_id, name, rss_url) VALUES ('UCSHARED1111111111111111', 'Moto & Gear Creator', 'https://example.com/rss')",
    ).run();

    // Channel A has a strict travel-only Show Bible; Channel B has no Show Bible and shares the same source
    db.prepare(
      `INSERT INTO tv_channels (channel_number, name, show_bible)
       VALUES (10, 'Moto Travel', 'Airs: on-the-road motorcycle travel, campfires. Cuts: gear reviews, unboxing.')`,
    ).run();
    db.prepare(`INSERT INTO tv_channels (channel_number, name) VALUES (11, 'Moto Everything')`).run();
    db.prepare('INSERT INTO channel_source_map (tv_channel_id, youtube_source_id) VALUES (1, 1), (2, 1)').run();

    const insVid = db.prepare(
      `INSERT INTO videos (yt_video_id, youtube_source_id, title, duration_sec, published_at, bouncer_status)
       VALUES (?, 1, ?, 900, '2026-12-10T10:00:00Z', 'ok')`,
    );
    insVid.run('tripEp01', 'Crossing the Andes by Motorcycle');
    insVid.run('gearRev01', 'Top 10 Helmet Unboxing & Gear Review');

    const mockLlmFetch = (async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                decisions: {
                  tripEp01: { decision: 'allow', reason: 'On-the-road motorcycle travel' },
                  gearRev01: { decision: 'reject', reason: 'Gear review / unboxing cut by Show Bible' },
                },
              }),
            },
          },
        ],
      }),
    })) as unknown as typeof fetch;

    const filterRes = await evaluatePendingChannelFilters(db, { fetchFn: mockLlmFetch });
    expect(filterRes.channelsEvaluated).toBe(1);
    expect(filterRes.allowed).toBe(1);
    expect(filterRes.rejected).toBe(1);

    // Global bouncer_status MUST remain 'ok'
    const vids = db.prepare('SELECT * FROM videos ORDER BY yt_video_id ASC').all() as VideoRow[];
    expect(vids.every((v) => v.bouncer_status === 'ok')).toBe(true);

    const filterRows = db
      .prepare('SELECT * FROM channel_video_filters ORDER BY yt_video_id ASC')
      .all() as ChannelVideoFilterRow[];
    expect(filterRows).toHaveLength(2);

    const start = new Date('2026-12-13T10:00:00Z');
    await rebuildAllSchedules(db, { now: start, horizonHours: 4 });

    const slotsA = db
      .prepare("SELECT * FROM schedule_slots WHERE tv_channel_id = 1 AND item_type = 'youtube'")
      .all() as ScheduleSlotRow[];
    const slotsB = db
      .prepare("SELECT * FROM schedule_slots WHERE tv_channel_id = 2 AND item_type = 'youtube'")
      .all() as ScheduleSlotRow[];

    expect(slotsA.some((s) => s.external_id === 'tripEp01')).toBe(true);
    expect(slotsA.some((s) => s.external_id === 'gearRev01')).toBe(false);
    // Channel B still airs BOTH videos!
    expect(slotsB.some((s) => s.external_id === 'tripEp01')).toBe(true);
    expect(slotsB.some((s) => s.external_id === 'gearRev01')).toBe(true);

    // Disabled LLM fails gracefully without blocking unscored videos
    updateSettings(db, { llm_provider: 'disabled' });
    insVid.run('tripEp02', 'Campfire Dinner in Baja');
    const disabledRes = await evaluatePendingChannelFilters(db);
    expect(disabledRes.skippedDisabled).toBe(true);
    await rebuildAllSchedules(db, { now: start, horizonHours: 4 });
    const slotsAAfter = db
      .prepare("SELECT * FROM schedule_slots WHERE tv_channel_id = 1 AND item_type = 'youtube'")
      .all() as ScheduleSlotRow[];
    expect(slotsAAfter.some((s) => s.external_id === 'tripEp02')).toBe(true);

    db.close();
  });

  it('4. scouts a channel into a pending draft and applies additively without touching existing channels', async () => {
    const { app, db } = await buildServer({ config: { dbPath: ':memory:' }, logger: false });
    try {
      updateSettings(db, { llm_provider: 'openai', llm_api_key: 'test-key' });

      // Pre-seed two existing channels
      db.prepare(
        "INSERT INTO youtube_sources (yt_channel_id, name, rss_url) VALUES ('UCEXIST11111111111111111', 'ExistingTech', 'https://example.com/rss')",
      ).run();
      db.prepare(
        `INSERT INTO tv_channels (channel_number, name, show_bible, channel_tempo)
         VALUES (1, 'Tech Network', 'Airs: hardware teardowns.', 'evergreen')`,
      ).run();
      db.prepare(
        `INSERT INTO tv_channels (channel_number, name, channel_mode)
         VALUES (2, 'Plex Movies', 'plex_247')`,
      ).run();
      db.prepare('INSERT INTO channel_source_map (tv_channel_id, youtube_source_id) VALUES (1, 1)').run();

      const cand1Id = 'UCMOTOA11111111111111111';
      const cand2Id = 'UCMOTOB22222222222222222';
      const searchHtml = makeVideoSearchHtml([
        {
          videoId: 'motoVid0001',
          title: 'Riding the Trans America Trail',
          channelId: cand1Id,
          channelName: 'Trail Rider',
        },
        {
          videoId: 'motoVid0002',
          title: 'Morocco Desert Moto Expedition',
          channelId: cand2Id,
          channelName: 'DualSport Nomad',
        },
      ]);

      const mockFetch = (async (url: string, init?: RequestInit) => {
        if (url.includes('/chat/completions')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            messages: Array<{ role: string; content: string }>;
          };
          const sys = body.messages[0]?.content ?? '';
          if (sys.includes('launching a brand-new specialty TV channel')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                choices: [
                  {
                    message: {
                      content: JSON.stringify({
                        director_memo: 'Saddle up — pure dual-sport expedition television.',
                        channel_number: 3,
                        name: 'Moto Expedition',
                        vibe: 'Dusty campfire adventure',
                        channel_tempo: 'evergreen',
                        show_bible: 'Airs: on-the-road motorcycle travel. Cuts: gear unboxing.',
                        max_video_age_hours: null,
                        expires_at: null,
                        rewrite_titles: false,
                        loop_pool: true,
                        repeat_cooldown_hours: 24,
                        broadcast_start_hour: null,
                        broadcast_end_hour: null,
                        video_queries: ['motorcycle overland trip', 'dual sport adventure ride'],
                        channel_queries: ['motorcycle travel vlog'],
                      }),
                    },
                  },
                ],
              }),
            };
          }
          if (sys.includes('curating the final source roster')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                choices: [
                  {
                    message: {
                      content: JSON.stringify({
                        director_memo: 'Selected full channel Trail Rider and targeted trip playlist from DualSport Nomad.',
                        selected_sources: [
                          {
                            channel_id: cand1Id,
                            source_type: 'channel',
                            playlist_id: null,
                            rationale: 'Dedicated overland rider',
                            sample_preview: [
                              { yt_video_id: 'motoVid0001', decision: 'allow', reason: 'Pure trail travel' },
                            ],
                          },
                          {
                            channel_id: cand2Id,
                            source_type: 'playlist',
                            playlist_id: 'PLmoroccoTrip99',
                            rationale: 'Isolates trip series from gear reviews',
                            sample_preview: [
                              { yt_video_id: 'motoVid0002', decision: 'allow', reason: 'Expedition film' },
                              { yt_video_id: 'gearVid0003', decision: 'reject', reason: 'Boot unboxing cut' },
                            ],
                          },
                        ],
                      }),
                    },
                  },
                ],
              }),
            };
          }
          // Topic filter call during apply
          return {
            ok: true,
            status: 200,
            json: async () => ({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      decisions: {
                        motoVid0001: { decision: 'allow', reason: 'Travel episode' },
                        motoVid0002: { decision: 'allow', reason: 'Desert trip' },
                      },
                    }),
                  },
                },
              ],
            }),
          };
        }

        if (url.includes('results?search_query=')) {
          return { ok: true, status: 200, text: async () => searchHtml };
        }
        if (url.includes(`/channel/${cand2Id}/playlists`)) {
          const plHtml = `<html><script>var ytInitialData = ${JSON.stringify({
            contents: {
              gridPlaylistRenderer: {
                playlistId: 'PLmoroccoTrip99',
                title: { simpleText: 'Morocco Trip' },
                videoCountShortText: { simpleText: '12' },
              },
            },
          })};</script></html>`;
          return { ok: true, status: 200, text: async () => plHtml };
        }
        if (url.includes(`/channel/${cand1Id}/playlists`)) {
          return { ok: true, status: 200, text: async () => '<html></html>' };
        }
        if (url.includes(`channel_id=${cand1Id}`)) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              makeRssXml('Trail Rider', [
                { id: 'motoVid0001', title: 'Riding the Trans America Trail', published: '2026-12-11T10:00:00Z' },
              ]),
          };
        }
        if (url.includes(`channel_id=${cand2Id}`)) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              makeRssXml('DualSport Nomad', [
                { id: 'motoVid0002', title: 'Morocco Desert Moto Expedition', published: '2026-12-11T10:00:00Z' },
                { id: 'gearVid0003', title: 'Boot Unboxing Review', published: '2026-12-10T10:00:00Z' },
              ]),
          };
        }
        if (url.includes('playlist_id=PLmoroccoTrip99')) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              makeRssXml('Morocco Trip', [
                { id: 'motoVid0002', title: 'Morocco Desert Moto Expedition', published: '2026-12-11T10:00:00Z' },
              ]),
          };
        }
        if (url.includes('watch?v=')) {
          return { ok: true, status: 200, text: async () => '"lengthSeconds":"1500"' };
        }
        if (url.includes('returnyoutubedislikeapi')) {
          return { ok: true, status: 200, json: async () => ({ likes: 300, dislikes: 3 }) };
        }
        return { ok: false, status: 404 };
      }) as unknown as typeof fetch;

      const scoutRes = await scoutChannelNow(
        db,
        { topic: 'Motorcycle Travels', tempoHint: 'auto' },
        { fetchFn: mockFetch, jitterMs: [0, 0] },
      );
      expect(scoutRes.ok).toBe(true);
      if (!scoutRes.ok) throw new Error('Expected ok');

      expect(scoutRes.draft.kind).toBe('scout_channel');
      expect(scoutRes.draft.status).toBe('pending');
      expect(scoutRes.draft.scout?.channel.sources).toHaveLength(2);
      expect(scoutRes.draft.scout?.channel.sources[1].source_type).toBe('playlist');
      expect(scoutRes.draft.scout?.channel.sources[1].yt_channel_id).toBe('playlist:PLmoroccoTrip99');

      // Live tv_channels & youtube_sources are still untouched while draft is pending
      expect((db.prepare('SELECT COUNT(*) as c FROM tv_channels').get() as { c: number }).c).toBe(2);
      expect((db.prepare('SELECT COUNT(*) as c FROM youtube_sources').get() as { c: number }).c).toBe(1);

      // Apply additively
      const applied = await applyScoutChannelDraft(
        db,
        scoutRes.draft.id,
        { overnight_scout_enabled: true },
        { fetchFn: mockFetch, now: new Date('2026-12-13T12:00:00Z') },
      );
      expect(applied.draft.status).toBe('applied');
      expect(applied.channel.channel_number).toBe(3);
      expect(applied.channel.name).toBe('Moto Expedition');
      expect(applied.channel.overnight_scout_enabled).toBe(1);
      expect(applied.sourcesAdded).toBe(2);
      expect(applied.videosPolled).toBe(2);
      expect(applied.slotsCreated).toBeGreaterThan(0);

      // Existing channels 1 & 2 remain completely intact
      const allChannels = db
        .prepare('SELECT * FROM tv_channels ORDER BY channel_number ASC')
        .all() as TvChannelRow[];
      expect(allChannels.map((c) => c.channel_number)).toEqual([1, 2, 3]);
      expect(allChannels[0].name).toBe('Tech Network');
      expect(allChannels[0].show_bible).toBe('Airs: hardware teardowns.');
      expect(allChannels[1].channel_mode).toBe('plex_247');

      // Async endpoint smoke test (POST /api/director/scout -> 202 + GET /api/director/scout/:jobId)
      // Point llm_base_url at an unreachable local port so background job fails immediately without hitting external network
      updateSettings(db, { llm_base_url: 'http://127.0.0.1:1' });
      const postRes = await app.inject({
        method: 'POST',
        url: '/api/director/scout',
        payload: { topic: 'Vintage Watches', tempoHint: 'evergreen' },
      });
      expect(postRes.statusCode).toBe(202);
      const job = postRes.json() as { jobId: string; status: string };
      expect(job.jobId).toBeTruthy();

      const getRes = await app.inject({
        method: 'GET',
        url: `/api/director/scout/${job.jobId}`,
      });
      expect(getRes.statusCode).toBe(200);
      await new Promise((r) => setTimeout(r, 30));

      // Verify /api/channels/:id/filter-eval validation on a channel without Show Bible
      const evalMissingRes = await app.inject({
        method: 'POST',
        url: '/api/channels/2/filter-eval',
        payload: {},
      });
      expect(evalMissingRes.statusCode).toBe(400);

      // Full lineup applyDirectorDraft preserves new columns on retained channels
      const lineupInfo = db
        .prepare(
          `INSERT INTO director_drafts (kind, status, director_memo, proposal_json)
           VALUES ('initial_lineup', 'pending', 'Memo', ?)`,
        )
        .run(
          JSON.stringify({
            director_memo: 'Memo',
            channels: [
              {
                channel_number: 1,
                name: 'Tech Network HD',
                vibe: 'Deep dives',
                rewrite_titles: false,
                loop_pool: true,
                repeat_cooldown_hours: 24,
                broadcast_start_hour: null,
                broadcast_end_hour: null,
                source_ids: [1],
                rationale: 'Keep',
              },
              {
                channel_number: 3,
                name: 'Moto Expedition',
                vibe: 'Adventure',
                rewrite_titles: false,
                loop_pool: true,
                repeat_cooldown_hours: 24,
                broadcast_start_hour: null,
                broadcast_end_hour: null,
                source_ids: [2, 3],
                rationale: 'Keep scouted channel metadata',
              },
            ],
          }),
        );
      await applyDirectorDraft(db, Number(lineupInfo.lastInsertRowid));
      const ch3After = db.prepare('SELECT * FROM tv_channels WHERE channel_number = 3').get() as TvChannelRow;
      expect(ch3After.show_bible).toContain('motorcycle travel');
      expect(ch3After.overnight_scout_enabled).toBe(1);
    } finally {
      await app.close();
      db.close();
    }
  });

  it('5. schedules news_desk newest-first with max_video_age_hours, expires_at Off-Air, and 6h evergreen poll throttling', async () => {
    const db = openDatabase(':memory:');
    const now = new Date('2026-12-13T12:00:00Z');

    db.prepare(
      `INSERT INTO youtube_sources (yt_channel_id, name, rss_url, source_type, poll_priority, last_polled_at)
       VALUES
         ('UCNEWS111111111111111111', 'Olympics Feed', 'https://example.com/news.xml', 'channel', 'hourly', '2026-12-13T10:30:00Z'),
         ('UCEVER222222222222222222', 'Evergreen Woodworking', 'https://example.com/ever.xml', 'channel', 'normal', '2026-12-13T10:30:00Z')`,
    ).run();

    db.prepare(
      `INSERT INTO tv_channels (channel_number, name, channel_tempo, max_video_age_hours, repeat_cooldown_hours)
       VALUES (20, 'Olympics Desk', 'news_desk', 48, 24)`,
    ).run();
    db.prepare(
      `INSERT INTO tv_channels (channel_number, name, channel_tempo, expires_at)
       VALUES (21, 'Ended Tournament', 'news_desk', '2026-12-12T23:59:59Z')`,
    ).run();
    db.prepare(
      `INSERT INTO tv_channels (channel_number, name, channel_tempo)
       VALUES (22, 'Woodshop TV', 'evergreen')`,
    ).run();

    db.prepare(
      'INSERT INTO channel_source_map (tv_channel_id, youtube_source_id) VALUES (1, 1), (2, 1), (3, 2)',
    ).run();

    const ins = db.prepare(
      `INSERT INTO videos (yt_video_id, youtube_source_id, title, duration_sec, published_at, bouncer_status)
       VALUES (?, 1, ?, 1200, ?, 'ok')`,
    );
    ins.run('staleVid99', '4 Days Old Recap', '2026-12-09T09:00:00Z'); // >48h old -> excluded
    ins.run('olderVid01', 'Yesterday Semifinals', '2026-12-12T10:00:00Z');
    ins.run('newestVid2', 'Gold Medal Final Today', '2026-12-13T11:00:00Z');

    await rebuildAllSchedules(db, { now, horizonHours: 4 });

    const newsSlots = db
      .prepare("SELECT * FROM schedule_slots WHERE tv_channel_id = 1 AND item_type = 'youtube' ORDER BY start_time ASC")
      .all() as ScheduleSlotRow[];
    expect(newsSlots.some((s) => s.external_id === 'staleVid99')).toBe(false);
    expect(newsSlots[0].external_id).toBe('newestVid2');
    expect(newsSlots[1].external_id).toBe('olderVid01');

    // Expired channel MUST emit Off-Air maintenance slot ("Special broadcast ended")
    const expiredSlots = db
      .prepare('SELECT * FROM schedule_slots WHERE tv_channel_id = 2 ORDER BY start_time ASC')
      .all() as ScheduleSlotRow[];
    expect(expiredSlots).toHaveLength(1);
    expect(expiredSlots[0].item_type).toBe('maintenance');
    expect(expiredSlots[0].external_id).toBe('off_air');
    expect(expiredSlots[0].title).toContain('Special Broadcast Ended');

    // Tempo-aware scheduled polling: polls news_desk source, skips <6h evergreen source
    const polledUrls: string[] = [];
    const pollRes = await pollAllSources(
      db,
      (async (url: string) => {
        polledUrls.push(url);
        return { ok: true, status: 200, text: async () => makeRssXml('Feed', []) };
      }) as unknown as typeof fetch,
      { respectTempoCadence: true, now },
    );
    expect(pollRes.polled).toBe(1);
    expect(pollRes.skippedEvergreen).toBe(1);
    expect(polledUrls).toEqual(['https://example.com/news.xml']);

    db.close();
  });

  it('6. returns creatorName on /api/epg/guide, emits <sub-title> in XMLTV, attributes tune_events, and supports overnight scout', async () => {
    const { app, db } = await buildServer({ config: { dbPath: ':memory:' }, logger: false });
    try {
      updateSettings(db, {
        llm_provider: 'openai',
        llm_api_key: 'test-key',
        maintenance_enabled: false,
      });

      db.prepare(
        "INSERT INTO youtube_sources (yt_channel_id, name, rss_url) VALUES ('UC_CREATOR_00000000000001', 'Itchy Boots', 'https://example.com/ib.xml')",
      ).run();
      db.prepare(
        `INSERT INTO tv_channels (channel_number, name, channel_tempo, show_bible, scout_topic, overnight_scout_enabled)
         VALUES (7, 'Adventure Moto', 'evergreen', 'Airs: solo motorcycle travel.', 'solo motorcycle travel', 1)`,
      ).run();
      db.prepare('INSERT INTO channel_source_map (tv_channel_id, youtube_source_id) VALUES (1, 1)').run();

      const now = new Date();
      const ch = db.prepare('SELECT * FROM tv_channels WHERE id = 1').get() as TvChannelRow;

      db.prepare(
        `INSERT INTO videos (yt_video_id, youtube_source_id, title, duration_sec, published_at, bouncer_status)
         VALUES ('ibEp0000001', 1, 'Crossing the Sahara', 1800, ?, 'ok'),
                ('ibEp0000002', 1, 'Atlas Mountains Pass', 1800, ?, 'ok')`,
      ).run(new Date(now.getTime() - 7200 * 1000).toISOString(), new Date(now.getTime() - 3600 * 1000).toISOString());

      await rebuildChannelSchedule(db, ch, { now, horizonHours: 4 });

      // /api/epg/guide includes creatorName & sourceId on currentSlot & nextSlot
      const guideRes = await app.inject({ method: 'GET', url: '/api/epg/guide' });
      expect(guideRes.statusCode).toBe(200);
      const guide = guideRes.json() as {
        channels: Array<{
          currentSlot: { creatorName: string | null; sourceId: number | null } | null;
          nextSlot: { creatorName: string | null; sourceId: number | null } | null;
        }>;
      };
      expect(guide.channels[0].currentSlot?.creatorName).toBe('Itchy Boots');
      expect(guide.channels[0].currentSlot?.sourceId).toBe(1);
      expect(guide.channels[0].nextSlot?.creatorName).toBe('Itchy Boots');
      expect(guide.channels[0].nextSlot?.sourceId).toBe(1);

      // generateXmltv emits <sub-title lang="en">Itchy Boots</sub-title>
      const xmltv = generateXmltv(db, 'http://localhost:8484');
      expect(xmltv).toContain('<sub-title lang="en">Itchy Boots</sub-title>');

      // tune_events video & source attribution
      const ctx = resolveSlotTuneContext(db, 1, null, now);
      expect(ctx.ytVideoId).toBeTruthy();
      expect(ctx.youtubeSourceId).toBe(1);
      recordTuneEvent(db, 1, new Date(now.getTime() - 120_000), now, ctx);
      const ev = db.prepare('SELECT * FROM tune_events ORDER BY id DESC LIMIT 1').get() as TuneEventRow;
      expect(ev.yt_video_id).toBe(ctx.ytVideoId);
      expect(ev.youtube_source_id).toBe(1);

      // Overnight re-scout check saves a pending scout_channel draft with target_channel_id = 1
      expect(isOvernightScoutDue(db, now)).toBe(true);
      const overnightRes = await runOvernightScoutCheck(db, {
        now,
        jitterMs: [0, 0],
        fetchFn: (async (url: string) => {
          if (url.includes('results?search_query=')) {
            return {
              ok: true,
              status: 200,
              text: async () =>
                makeVideoSearchHtml([
                  {
                    videoId: 'newMotoVid9',
                    title: 'Alaska to Tierra del Fuego',
                    channelId: 'UCNEWMOTO9999999999999999',
                    channelName: 'Noraly Friend',
                  },
                ]),
            };
          }
          if (url.includes('channel_id=UCNEWMOTO9999999999999999')) {
            return {
              ok: true,
              status: 200,
              text: async () =>
                makeRssXml('Noraly Friend', [
                  { id: 'newMotoVid9', title: 'Alaska to Tierra del Fuego', published: '2026-12-12T10:00:00Z' },
                ]),
            };
          }
          if (url.includes('/chat/completions')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                choices: [
                  {
                    message: {
                      content: JSON.stringify({
                        director_memo: 'Found a strong solo moto travel channel overnight.',
                        selected_sources: [
                          {
                            channel_id: 'UCNEWMOTO9999999999999999',
                            rationale: 'Matches solo motorcycle travel bible',
                          },
                        ],
                      }),
                    },
                  },
                ],
              }),
            };
          }
          return { ok: false, status: 404 };
        }) as unknown as typeof fetch,
      });
      expect(overnightRes.checked).toBe(true);
      expect(overnightRes.draftId).toBeGreaterThan(0);
      expect(isOvernightScoutDue(db, new Date(now.getTime() + 2 * 3600 * 1000))).toBe(false);
    } finally {
      await app.close();
      db.close();
    }
  });

  it('7. overnight scout supports per-channel scout_recency (including hour) and Director Auto-Pilot auto-apply', async () => {
    const db = openDatabase(':memory:');
    try {
      updateSettings(db, {
        llm_provider: 'openai',
        llm_api_key: 'sk-test-autopilot',
        llm_base_url: 'https://mock-llm.local/v1',
        llm_model: 'gpt-4o-mini',
      });

      const chInfo = db
        .prepare(
          `INSERT INTO tv_channels
            (channel_number, name, channel_tempo, show_bible, scout_topic, overnight_scout_enabled, overnight_scout_auto_apply, scout_recency)
           VALUES (103, 'Breaking Desk', 'news_desk', 'Airs: Live breaking updates. Cuts: Podcasts.', 'breaking news live', 1, 1, 'hour')`,
        )
        .run();
      const chId = Number(chInfo.lastInsertRowid);

      const seenSearchUrls: string[] = [];
      const res = await runOvernightScoutCheck(db, {
        now: new Date('2026-12-18T10:00:00Z'),
        jitterMs: [0, 0],
        skipPoll: true,
        fetchFn: (async (url: string) => {
          if (url.includes('youtube.com/results')) {
            seenSearchUrls.push(url);
            return {
              ok: true,
              status: 200,
              text: async () =>
                makeVideoSearchHtml([
                  {
                    videoId: 'brkVid00001',
                    title: 'Breaking Update From Field',
                    channelId: 'UCBREAKNEWS1111111111111',
                    channelName: 'Field Dispatch',
                  },
                ]),
            };
          }
          if (url.includes('channel_id=UCBREAKNEWS1111111111111')) {
            return {
              ok: true,
              status: 200,
              text: async () =>
                makeRssXml('Field Dispatch', [
                  { id: 'brkVid00001', title: 'Breaking Update From Field', published: '2026-12-18T09:40:00Z' },
                ]),
            };
          }
          if (url.includes('/chat/completions')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                choices: [
                  {
                    message: {
                      content: JSON.stringify({
                        director_memo: 'Auto-pilot added Field Dispatch.',
                        selected_sources: [
                          { channel_id: 'UCBREAKNEWS1111111111111', rationale: 'Fresh breaking updates' },
                        ],
                      }),
                    },
                  },
                ],
              }),
            };
          }
          return { ok: false, status: 404 };
        }) as unknown as typeof fetch,
      });

      expect(res.checked).toBe(true);
      expect(res.autoApplied).toBe(true);
      expect(res.sourcesAdded).toBe(1);
      expect(seenSearchUrls[0]).toContain('sp=EgQIARAB');

      const draft = db.prepare('SELECT status FROM director_drafts WHERE id = ?').get(res.draftId) as {
        status: string;
      };
      expect(draft.status).toBe('applied');

      const mapped = db
        .prepare('SELECT COUNT(*) as c FROM channel_source_map WHERE tv_channel_id = ?')
        .get(chId) as { c: number };
      expect(mapped.c).toBe(1);
    } finally {
      db.close();
    }
  });
});
