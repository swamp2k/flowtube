import { describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../src/db/index.js';
import { buildServer } from '../src/index.js';
import {
  YoutubeUrlCache,
  buildFfmpegArgs,
  StreamManager,
} from '../src/services/streamer.js';
import { pruneLegacyShorts } from '../src/services/youtube.js';
import { rebuildAllSchedules, rebuildChannelSchedule } from '../src/services/scheduler.js';
import { applyDirectorDraft, proposeInitialLineup } from '../src/services/director.js';
import { updateSettings } from '../src/services/settings.js';
import { generateXmltv } from '../src/services/epg.js';
import {
  fetchPlexMoviesByLibraryGenre,
  findPreferredEnglishAudioIndex,
  resolvePlexStreamInfo,
} from '../src/services/plex.js';
import type { ScheduleSlotRow, TvChannelRow } from '../src/db/index.js';

describe('Cable Flow — Fast-Zap Backend & URL Pre-Resolver', () => {
  it('deduplicates in-flight resolutions, caches hits within TTL, and expires cleanly', async () => {
    const cache = new YoutubeUrlCache(10_000);
    let calls = 0;
    const resolver = async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 10));
      return { urls: ['https://cdn.example/video.mp4'] };
    };

    const [a, b] = await Promise.all([
      cache.getOrResolve('vod', 'abc12345678', '720p', resolver),
      cache.getOrResolve('vod', 'abc12345678', '720p', resolver),
    ]);
    expect(a).toEqual(['https://cdn.example/video.mp4']);
    expect(b).toEqual(['https://cdn.example/video.mp4']);
    expect(calls).toBe(1);

    // Subsequent call hits cache without invoking resolver
    const c = await cache.getOrResolve('vod', 'abc12345678', '720p', resolver);
    expect(c).toEqual(['https://cdn.example/video.mp4']);
    expect(calls).toBe(1);

    // Expired lookup returns null
    expect(cache.get('vod', 'abc12345678', '720p', Date.now() + 20_000)).toBeNull();
  });

  it('emits 1s GOP (-g 30), fast probe flags, and skips -ss/-t for youtube_live', () => {
    const vodSlot: ScheduleSlotRow = {
      id: 1,
      tv_channel_id: 1,
      item_type: 'youtube',
      external_id: 'dQw4w9WgXcQ',
      title: 'VOD Show',
      description: '',
      thumbnail_url: null,
      start_time: '2026-12-11T10:00:00.000Z',
      end_time: '2026-12-11T10:15:00.000Z',
      duration_sec: 900,
    };

    const vodArgs = buildFfmpegArgs({
      slot: vodSlot,
      seekOffsetSec: 120,
      remainingSec: 780,
      sourceUrls: ['https://cdn.example/v.mp4'],
      hwAccel: 'cpu',
      quality: '720p',
    });
    expect(vodArgs).toContain('-g');
    expect(vodArgs[vodArgs.indexOf('-g') + 1]).toBe('30');
    expect(vodArgs).toContain('-probesize');
    expect(vodArgs).toContain('-analyzeduration');
    expect(vodArgs).toContain('-muxpreload');
    expect(vodArgs).toContain('-ss');
    expect(vodArgs).toContain('-t');

    const liveSlot: ScheduleSlotRow = {
      ...vodSlot,
      item_type: 'youtube_live',
      external_id: 'jfKfPfyJRdk',
      title: 'Lofi Girl Live',
    };
    const liveArgs = buildFfmpegArgs({
      slot: liveSlot,
      seekOffsetSec: 500,
      remainingSec: 3000,
      sourceUrls: ['https://cdn.example/live.m3u8'],
      hwAccel: 'cpu',
      quality: '720p',
    });
    expect(liveArgs).not.toContain('-ss');
    expect(liveArgs).not.toContain('-t');
    expect(liveArgs).toContain('-g');
    expect(liveArgs[liveArgs.indexOf('-g') + 1]).toBe('30');
  });

  it('prewarms Ch-1 and Ch+1 adjacent channels into urlCache', async () => {
    const db = openDatabase(':memory:');
    const now = new Date('2026-12-11T12:00:00.000Z');
    const startIso = '2026-12-11T11:30:00.000Z';
    const endIso = '2026-12-11T12:30:00.000Z';

    const ch1 = Number(
      db.prepare("INSERT INTO tv_channels (channel_number, name, enabled) VALUES (2, 'Ch2', 1)").run().lastInsertRowid,
    );
    const ch2 = Number(
      db.prepare("INSERT INTO tv_channels (channel_number, name, enabled) VALUES (5, 'Ch5', 1)").run().lastInsertRowid,
    );
    const ch3 = Number(
      db.prepare("INSERT INTO tv_channels (channel_number, name, enabled) VALUES (9, 'Ch9', 1)").run().lastInsertRowid,
    );

    const insSlot = db.prepare(
      `INSERT INTO schedule_slots (tv_channel_id, item_type, external_id, title, start_time, end_time, duration_sec)
       VALUES (?, 'youtube', ?, 'Show', ?, ?, 3600)`,
    );
    insSlot.run(ch1, 'vid_ch1_0001', startIso, endIso);
    insSlot.run(ch2, 'vid_ch2_0002', startIso, endIso);
    insSlot.run(ch3, 'vid_ch3_0003', startIso, endIso);

    const resolvedIds: string[] = [];
    const streamer = new StreamManager(db, {
      resolveYoutubeUrl: async (videoId) => {
        resolvedIds.push(videoId);
        return { urls: [`https://cdn.example/${videoId}.mp4`] };
      },
    });

    const warmed = await streamer.prewarmAdjacentChannels(ch2, now);
    expect(warmed.sort()).toEqual([ch1, ch3].sort());
    expect(resolvedIds.sort()).toEqual(['vid_ch1_0001', 'vid_ch3_0003']);
    expect(streamer.urlCache.get('vod', 'vid_ch1_0001', '720p', now.getTime())).toEqual([
      'https://cdn.example/vid_ch1_0001.mp4',
    ]);
    db.close();
  });
});

describe('Cable Flow — Legacy Shorts Pruner', () => {
  it('prunes legacy Shorts (<=65s or #Shorts) while keeping normal videos', async () => {
    const db = openDatabase(':memory:');
    const srcId = Number(
      db
        .prepare(
          "INSERT INTO youtube_sources (yt_channel_id, name, rss_url, enabled) VALUES ('UCtest000000000000000001', 'Creator A', 'https://example.com/rss', 1)",
        )
        .run().lastInsertRowid,
    );
    const chId = Number(
      db.prepare("INSERT INTO tv_channels (channel_number, name, enabled) VALUES (10, 'Tech', 1)").run().lastInsertRowid,
    );

    const insVid = db.prepare(
      `INSERT INTO videos (yt_video_id, youtube_source_id, title, description, duration_sec, published_at, bouncer_status)
       VALUES (?, ?, ?, ?, ?, '2026-12-10T10:00:00.000Z', 'ok')`,
    );
    insVid.run('short35sec0', srcId, 'Quick Clip', '', 35);
    insVid.run('shortTag90s', srcId, 'Funny Moment #Shorts', 'desc', 90);
    insVid.run('normal600s0', srcId, 'Full Review', 'in-depth review', 600);

    db.prepare(
      `INSERT INTO schedule_slots (tv_channel_id, item_type, external_id, title, start_time, end_time, duration_sec)
       VALUES (?, 'youtube', 'short35sec0', 'Quick Clip', '2026-12-11T14:00:00.000Z', '2026-12-11T14:00:35.000Z', 35)`,
    ).run(chId);

    const res = await pruneLegacyShorts(db, {
      verifyBorderline: false,
      now: new Date('2026-12-11T12:00:00.000Z'),
    });

    expect(res.pruned).toBe(2);
    expect(res.prunedVideoIds.sort()).toEqual(['short35sec0', 'shortTag90s']);
    expect(res.affectedSources).toBe(1);

    const remaining = (db.prepare('SELECT yt_video_id FROM videos').all() as Array<{ yt_video_id: string }>).map(
      (r) => r.yt_video_id,
    );
    expect(remaining).toEqual(['normal600s0']);

    const futureSlots = db
      .prepare("SELECT * FROM schedule_slots WHERE external_id = 'short35sec0'")
      .all();
    expect(futureSlots).toHaveLength(0);
    db.close();
  });
});

describe('Cable Flow — 24/7 Plex/Jellyfin & Live YouTube Channels', () => {
  it('schedules 24/7 plex_247 episodes and youtube_live blocks without YouTube sources', async () => {
    const db = openDatabase(':memory:');
    updateSettings(db, {
      plex_url: 'http://plex.local:32400',
      plex_token: 'secret',
      maintenance_enabled: false,
    });

    const plexChId = Number(
      db
        .prepare(
          `INSERT INTO tv_channels (channel_number, name, enabled, channel_mode, channel_mode_config)
           VALUES (50, '90s Sitcoms', 1, 'plex_247', ?)`,
        )
        .run(JSON.stringify({ library_id: '2', media_type: 'episode' })).lastInsertRowid,
    );

    const liveChId = Number(
      db
        .prepare(
          `INSERT INTO tv_channels (channel_number, name, enabled, channel_mode, channel_mode_config)
           VALUES (60, 'Lofi Radio', 1, 'youtube_live', ?)`,
        )
        .run(JSON.stringify({ live_url: 'https://www.youtube.com/watch?v=jfKfPfyJRdk', label: 'Lofi Hip Hop Live' }))
        .lastInsertRowid,
    );

    const mockFetch = vi.fn(async (url: string | URL) => {
      const s = String(url);
      if (s.includes('/library/sections') && !s.includes('/all')) {
        return new Response(
          JSON.stringify({ MediaContainer: { Directory: [{ key: '2', title: 'TV Shows', type: 'show' }] } }),
          { status: 200 },
        );
      }
      if (s.includes('/library/sections/2/all')) {
        return new Response(
          JSON.stringify({
            MediaContainer: {
              Metadata: [
                {
                  ratingKey: 'ep1',
                  type: 'episode',
                  grandparentTitle: 'Seinfeld',
                  parentIndex: 4,
                  index: 11,
                  title: 'The Contest',
                  duration: 1380_000,
                  thumb: '/thumb/ep1',
                },
                {
                  ratingKey: 'ep2',
                  type: 'episode',
                  grandparentTitle: 'Seinfeld',
                  parentIndex: 5,
                  index: 2,
                  title: 'The Puffy Shirt',
                  duration: 1380_000,
                  thumb: '/thumb/ep2',
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const now = new Date('2026-12-11T10:00:00.000Z');
    const plexCh = db.prepare('SELECT * FROM tv_channels WHERE id = ?').get(plexChId) as TvChannelRow;
    const liveCh = db.prepare('SELECT * FROM tv_channels WHERE id = ?').get(liveChId) as TvChannelRow;

    const plexCount = await rebuildChannelSchedule(db, plexCh, { now, horizonHours: 12, fetchFn: mockFetch });
    const liveCount = await rebuildChannelSchedule(db, liveCh, { now, horizonHours: 12 });

    expect(plexCount).toBeGreaterThan(20);
    expect(liveCount).toBe(6); // 12h / 2h blocks

    const firstPlex = db
      .prepare('SELECT * FROM schedule_slots WHERE tv_channel_id = ? ORDER BY start_time ASC LIMIT 1')
      .get(plexChId) as ScheduleSlotRow;
    expect(firstPlex.item_type).toBe('plex_movie');
    expect(firstPlex.title).toContain('Seinfeld S04E11');

    const firstLive = db
      .prepare('SELECT * FROM schedule_slots WHERE tv_channel_id = ? ORDER BY start_time ASC LIMIT 1')
      .get(liveChId) as ScheduleSlotRow;
    expect(firstLive.item_type).toBe('youtube_live');
    expect(firstLive.external_id).toBe('jfKfPfyJRdk');
    expect(firstLive.title).toBe('Lofi Hip Hop Live');

    const xmltv = generateXmltv(db, 'http://localhost:8484');
    expect(xmltv).toContain('<category lang="en">Live</category>');
    expect(xmltv).toContain('Lofi Hip Hop Live');
    db.close();
  });
});

describe('Cable Flow — AI Director Target Channels & Preservation', () => {
  it('passes targetChannels into prompt and preserves non-YouTube 24/7 channels on apply', async () => {
    const db = openDatabase(':memory:');
    updateSettings(db, {
      llm_provider: 'openai',
      llm_api_key: 'sk-test',
      llm_model: 'gpt-4o-mini',
    });

    const srcId = Number(
      db
        .prepare(
          "INSERT INTO youtube_sources (yt_channel_id, name, rss_url, enabled) VALUES ('UCdir0000000000000000001', 'Tech Sub', 'https://example.com/rss', 1)",
        )
        .run().lastInsertRowid,
    );

    // Pre-existing 24/7 Plex channel on Ch #50
    db.prepare(
      `INSERT INTO tv_channels (channel_number, name, enabled, channel_mode, channel_mode_config)
       VALUES (50, 'Sci-Fi 24/7', 1, 'plex_247', '{}')`,
    ).run();

    let capturedSystem = '';
    const mockFetch = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages?: Array<{ role: string; content: string }>;
      };
      capturedSystem = body.messages?.find((m) => m.role === 'system')?.content ?? '';
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  director_memo: '35-channel dial ready!',
                  channels: [
                    {
                      channel_number: 50, // Deliberate collision with Plex 24/7 channel #50
                      name: 'Tech Prime',
                      vibe: 'Crisp tech',
                      rewrite_titles: true,
                      loop_pool: true,
                      repeat_cooldown_hours: 24,
                      broadcast_start_hour: null,
                      broadcast_end_hour: null,
                      source_ids: [srcId],
                      rationale: 'Main tech channel',
                    },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const proposed = await proposeInitialLineup(db, { targetChannels: 35, fetchFn: mockFetch });
    expect(proposed.ok).toBe(true);
    // 35 total minus 1 reserved Plex channel = target ~34 YouTube channels
    expect(capturedSystem).toContain('target ~34');
    expect(capturedSystem).toContain('[50]');

    if (proposed.ok) {
      await applyDirectorDraft(db, proposed.draft.id);
      const allCh = db
        .prepare('SELECT channel_number, name, channel_mode FROM tv_channels ORDER BY channel_number ASC')
        .all() as Array<{ channel_number: number; name: string; channel_mode: string }>;
      // Plex 24/7 channel #50 must still exist untouched, and Tech Prime shifted to #51
      expect(allCh.find((c) => c.channel_number === 50)).toEqual({
        channel_number: 50,
        name: 'Sci-Fi 24/7',
        channel_mode: 'plex_247',
      });
      expect(allCh.find((c) => c.name === 'Tech Prime')?.channel_number).toBe(51);
    }
    db.close();
  });
});

describe('Cable Flow — /api/epg/guide & /api/stream/:id/prewarm', () => {
  it('serves lightweight JSON guide ordered by channel_number', async () => {
    const { app, db } = await buildServer({
      config: { dbPath: ':memory:', cacheDir: '/tmp/flowtube-test-cache-cf' },
      logger: false,
    });

    const chId = Number(
      db
        .prepare(
          `INSERT INTO tv_channels (channel_number, name, enabled, channel_mode, channel_mode_config)
           VALUES (12, 'Ambient Live', 1, 'youtube_live', '{"video_id":"jfKfPfyJRdk","label":"Ambient Stream"}')`,
        )
        .run().lastInsertRowid,
    );
    await rebuildAllSchedules(db);

    const res = await app.inject({ method: 'GET', url: '/api/epg/guide' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      channels: Array<{ channel: { id: number; channel_number: number }; streamUrl: string; currentSlot: { title: string } | null }>;
    };
    expect(body.channels).toHaveLength(1);
    expect(body.channels[0].channel.id).toBe(chId);
    expect(body.channels[0].streamUrl).toBe(`/stream/${chId}`);
    expect(body.channels[0].currentSlot?.title).toBe('Ambient Stream');

    const warmRes = await app.inject({ method: 'POST', url: `/api/stream/${chId}/prewarm` });
    expect(warmRes.statusCode).toBe(200);
    expect(warmRes.json()).toEqual({ ok: true, warmed: [] });

    await app.close();
    db.close();
  });
});

describe('Plex English Audio Enforcement', () => {
  it('queries Plex with audioLanguage=eng by default and maps English track on dual-audio files', async () => {
    const db = openDatabase(':memory:');
    updateSettings(db, { plex_url: 'http://plex.local:32400', plex_token: 'tok123' });

    const seenUrls: string[] = [];
    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.endsWith('/library/sections')) {
        return new Response(
          JSON.stringify({ MediaContainer: { Directory: [{ key: '2', title: 'TV Shows', type: 'show' }] } }),
          { status: 200 },
        );
      }
      if (url.includes('/library/sections/2/genre')) {
        return new Response(
          JSON.stringify({ MediaContainer: { Directory: [{ key: '13539', title: 'Sci-Fi & Fantasy' }] } }),
          { status: 200 },
        );
      }
      if (url.includes('/library/sections/2/all')) {
        return new Response(
          JSON.stringify({
            MediaContainer: {
              Metadata: [
                {
                  ratingKey: '4907',
                  type: 'episode',
                  grandparentTitle: 'Supernatural',
                  parentIndex: 4,
                  index: 16,
                  title: 'On the Head of a Pin',
                  duration: 2449000,
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/library/metadata/4907')) {
        return new Response(
          JSON.stringify({
            MediaContainer: {
              Metadata: [
                {
                  ratingKey: '4907',
                  Media: [
                    {
                      Part: [
                        {
                          key: '/library/parts/99/file.mkv',
                          Stream: [
                            { streamType: 1 },
                            { streamType: 2, languageCode: 'spa', languageTag: 'es', language: 'Español' },
                            { streamType: 2, languageCode: 'eng', languageTag: 'en', language: 'English' },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const items = await fetchPlexMoviesByLibraryGenre(db, '2', 'Sci-Fi & Fantasy', mockFetch, {
      mediaType: 'episode',
    });
    expect(items).toHaveLength(1);
    const allQuery = seenUrls.find((u) => u.includes('/library/sections/2/all')) ?? '';
    expect(allQuery).toContain('show.genre=13539');
    expect(allQuery).toContain('audioLanguage=eng');

    const resolved = await resolvePlexStreamInfo(db, '4907', mockFetch);
    expect(resolved?.url).toContain('/library/parts/99/file.mkv?X-Plex-Token=tok123');
    expect(resolved?.audioStreamIndex).toBe(1);
    expect(findPreferredEnglishAudioIndex([{ streamType: 2, languageCode: 'eng' }])).toBeUndefined();

    const slot: ScheduleSlotRow = {
      id: 1,
      tv_channel_id: 61,
      item_type: 'plex_movie',
      external_id: '4907',
      title: 'Supernatural S04E16',
      description: '',
      thumbnail_url: '',
      start_time: new Date().toISOString(),
      end_time: new Date(Date.now() + 2400_000).toISOString(),
      duration_sec: 2400,
    };
    const ffArgs = buildFfmpegArgs({
      slot,
      seekOffsetSec: 10,
      remainingSec: 2390,
      sourceUrls: [resolved!.url],
      preferredAudioIndex: resolved!.audioStreamIndex,
    });
    const mapIdx = ffArgs.indexOf('-map');
    expect(mapIdx).toBeGreaterThan(-1);
    expect(ffArgs.slice(mapIdx, mapIdx + 4)).toEqual(['-map', '0:v:0', '-map', '0:a:1?']);

    db.close();
  });
});

describe('Xtream Codes API Compatibility', () => {
  it('supports auth, configurable simple/blank passwords, categories, streams, EPG, xmltv.php, and HEAD /live', async () => {
    const { app, db } = await buildServer({
      config: { dbPath: ':memory:', cacheDir: '/tmp/flowtube-test-cache-xt' },
      logger: false,
    });

    // Set a 1-character password with zero complexity requirements
    updateSettings(db, { xtream_username: 'tv', xtream_password: '1' });

    const chId = Number(
      db
        .prepare(
          `INSERT INTO tv_channels (channel_number, name, enabled, channel_mode, channel_mode_config)
           VALUES (7, 'News Live', 1, 'youtube_live', '{"video_id":"jfKfPfyJRdk","label":"Live News"}')`,
        )
        .run().lastInsertRowid,
    );
    await rebuildAllSchedules(db);

    // Wrong password rejected with auth: 0
    const badAuth = await app.inject({ method: 'GET', url: '/player_api.php?username=tv&password=wrong' });
    expect(badAuth.statusCode).toBe(200);
    expect(badAuth.json()).toEqual({ user_info: { auth: 0 } });

    // Correct 1-char password succeeds
    const goodAuth = await app.inject({ method: 'GET', url: '/player_api.php?username=tv&password=1' });
    expect(goodAuth.statusCode).toBe(200);
    const authBody = goodAuth.json() as { user_info: { auth: number; status: string }; server_info: { port: string } };
    expect(authBody.user_info.auth).toBe(1);
    expect(authBody.user_info.status).toBe('Active');

    // Categories & Streams
    const cats = await app.inject({
      method: 'GET',
      url: '/player_api.php?username=tv&password=1&action=get_live_categories',
    });
    expect(cats.json()).toEqual([{ category_id: '4', category_name: '24/7 Live', parent_id: 0 }]);

    const streams = await app.inject({
      method: 'GET',
      url: '/player_api.php?username=tv&password=1&action=get_live_streams',
    });
    const streamList = streams.json() as Array<{ stream_id: number; num: number; name: string }>;
    expect(streamList).toHaveLength(1);
    expect(streamList[0]).toMatchObject({ stream_id: chId, num: 7, name: 'News Live' });

    // Short EPG (base64 encoded title)
    const epg = await app.inject({
      method: 'GET',
      url: `/player_api.php?username=tv&password=1&action=get_short_epg&stream_id=${chId}`,
    });
    const epgBody = epg.json() as { epg_listings: Array<{ title: string }> };
    expect(epgBody.epg_listings.length).toBeGreaterThan(0);
    expect(Buffer.from(epgBody.epg_listings[0].title, 'base64').toString('utf8')).toBe('Live News');

    // xmltv.php + HEAD /live/:u/:p/:id.ts
    const xml = await app.inject({ method: 'GET', url: '/xmltv.php?username=tv&password=1' });
    expect(xml.statusCode).toBe(200);
    expect(xml.body).toContain('<tv ');

    const headLive = await app.inject({ method: 'HEAD', url: `/live/tv/1/${chId}.ts` });
    expect(headLive.statusCode).toBe(200);
    expect(headLive.headers['content-type']).toBe('video/mp2t');

    // Blank password accepts any credentials
    updateSettings(db, { xtream_password: '' });
    const openAuth = await app.inject({ method: 'GET', url: '/player_api.php?username=anyone&password=anything' });
    expect((openAuth.json() as { user_info: { auth: number } }).user_info.auth).toBe(1);

    await app.close();
    db.close();
  });
});

describe('Plex English Audio Enforcement', () => {
  it('queries Plex with audioLanguage=eng by default and maps English track on dual-audio files', async () => {
    const db = openDatabase(':memory:');
    updateSettings(db, { plex_url: 'http://plex.local:32400', plex_token: 'tok123' });

    const seenUrls: string[] = [];
    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.endsWith('/library/sections')) {
        return new Response(
          JSON.stringify({ MediaContainer: { Directory: [{ key: '2', title: 'TV Shows', type: 'show' }] } }),
          { status: 200 },
        );
      }
      if (url.includes('/library/sections/2/genre')) {
        return new Response(
          JSON.stringify({ MediaContainer: { Directory: [{ key: '13539', title: 'Sci-Fi & Fantasy' }] } }),
          { status: 200 },
        );
      }
      if (url.includes('/library/sections/2/all')) {
        return new Response(
          JSON.stringify({
            MediaContainer: {
              Metadata: [
                {
                  ratingKey: '4907',
                  type: 'episode',
                  grandparentTitle: 'Supernatural',
                  parentIndex: 4,
                  index: 16,
                  title: 'On the Head of a Pin',
                  duration: 2449000,
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/library/metadata/4907')) {
        return new Response(
          JSON.stringify({
            MediaContainer: {
              Metadata: [
                {
                  ratingKey: '4907',
                  Media: [
                    {
                      Part: [
                        {
                          key: '/library/parts/99/file.mkv',
                          Stream: [
                            { streamType: 1 },
                            { streamType: 2, languageCode: 'spa', languageTag: 'es', language: 'Español' },
                            { streamType: 2, languageCode: 'eng', languageTag: 'en', language: 'English' },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const items = await fetchPlexMoviesByLibraryGenre(db, '2', 'Sci-Fi & Fantasy', mockFetch, {
      mediaType: 'episode',
    });
    expect(items).toHaveLength(1);
    const allQuery = seenUrls.find((u) => u.includes('/library/sections/2/all')) ?? '';
    expect(allQuery).toContain('show.genre=13539');
    expect(allQuery).toContain('audioLanguage=eng');

    const resolved = await resolvePlexStreamInfo(db, '4907', mockFetch);
    expect(resolved?.url).toContain('/library/parts/99/file.mkv?X-Plex-Token=tok123');
    expect(resolved?.audioStreamIndex).toBe(1);
    expect(findPreferredEnglishAudioIndex([{ streamType: 2, languageCode: 'eng' }])).toBeUndefined();

    const slot: ScheduleSlotRow = {
      id: 1,
      tv_channel_id: 61,
      item_type: 'plex_movie',
      external_id: '4907',
      title: 'Supernatural S04E16',
      description: '',
      thumbnail_url: '',
      start_time: new Date().toISOString(),
      end_time: new Date(Date.now() + 2400_000).toISOString(),
      duration_sec: 2400,
    };
    const ffArgs = buildFfmpegArgs({
      slot,
      seekOffsetSec: 10,
      remainingSec: 2390,
      sourceUrls: [resolved!.url],
      preferredAudioIndex: resolved!.audioStreamIndex,
    });
    const mapIdx = ffArgs.indexOf('-map');
    expect(mapIdx).toBeGreaterThan(-1);
    expect(ffArgs.slice(mapIdx, mapIdx + 4)).toEqual(['-map', '0:v:0', '-map', '0:a:1?']);

    db.close();
  });
});
