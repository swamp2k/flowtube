import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/index.js';
import { getSettings, updateSettings } from '../src/services/settings.js';
import {
  aggregateRatingsStats,
  isRatingsReviewDue,
  runDirectorRatingsReview,
  type DiscordWebhookPayload,
} from '../src/services/ratingsReview.js';
import { listDirectorDrafts } from '../src/services/director.js';
import { buildServer } from '../src/index.js';

describe('Milestone 4: 14-Day Director Ratings Memo via Discord Webhook', () => {
  it('aggregates last 14 days of tune_events ignoring <15s flips for watch time, ranking skips, and detecting upload starvation', () => {
    const db = openDatabase(':memory:');
    const now = new Date('2026-12-10T16:00:00Z');

    // Sources: Src 1 healthy (12/mo, 4 videos), Src 2 starving (0.3/mo, 1 video)
    db.prepare(
      `INSERT INTO youtube_sources (yt_channel_id, name, rss_url, uploads_per_month, avg_duration_sec, is_dormant)
       VALUES ('UC_HEALTHY_000000000001', 'HealthyTech', 'https://yt/1', 12, 900, 0)`,
    ).run();
    db.prepare(
      `INSERT INTO youtube_sources (yt_channel_id, name, rss_url, uploads_per_month, avg_duration_sec, is_dormant)
       VALUES ('UC_STARVED_000000000002', 'RareDocs', 'https://yt/2', 0.3, 1800, 0)`,
    ).run();

    db.prepare("INSERT INTO tv_channels (channel_number, name) VALUES (1, 'Tech Pulse')").run();
    db.prepare("INSERT INTO tv_channels (channel_number, name) VALUES (2, 'Starved Docs')").run();
    db.prepare('INSERT INTO channel_source_map (tv_channel_id, youtube_source_id) VALUES (1, 1)').run();
    db.prepare('INSERT INTO channel_source_map (tv_channel_id, youtube_source_id) VALUES (2, 2)').run();

    const insVid = db.prepare(
      `INSERT INTO videos (yt_video_id, youtube_source_id, title, duration_sec, published_at, bouncer_status)
       VALUES (?, ?, ?, 900, '2026-12-05T00:00:00Z', 'ok')`,
    );
    insVid.run('h1', 1, 'V1');
    insVid.run('h2', 1, 'V2');
    insVid.run('h3', 1, 'V3');
    insVid.run('h4', 1, 'V4');
    insVid.run('s1', 2, 'Rare Doc 1');

    const insTune = db.prepare(
      `INSERT INTO tune_events (tv_channel_id, started_at, ended_at, duration_sec, is_surf_flip)
       VALUES (?, ?, ?, ?, ?)`,
    );
    // Recent real watches on Ch 1 (3600s + 1800s = 5400s = 90m)
    insTune.run(1, '2026-12-08T20:00:00Z', '2026-12-08T21:00:00Z', 3600, 0);
    insTune.run(1, '2026-12-09T20:00:00Z', '2026-12-09T20:30:00Z', 1800, 0);
    // 10s surf flip on Ch 1 -> must NOT be added to watch_seconds
    insTune.run(1, '2026-12-09T21:00:00Z', '2026-12-09T21:00:10Z', 10, 1);
    // Old event (>14 days ago) -> must be excluded completely
    insTune.run(1, '2026-11-01T10:00:00Z', '2026-11-01T12:00:00Z', 7200, 0);

    // Ch 2 gets 3 quick surf flips (<15s) and 0 real watch sessions
    insTune.run(2, '2026-12-07T18:00:00Z', '2026-12-07T18:00:06Z', 6, 1);
    insTune.run(2, '2026-12-08T18:00:00Z', '2026-12-08T18:00:09Z', 9, 1);
    insTune.run(2, '2026-12-09T18:00:00Z', '2026-12-09T18:00:04Z', 4, 1);

    const stats = aggregateRatingsStats(db, { days: 14, now });

    expect(stats.total_watch_seconds).toBe(5400);
    expect(stats.total_sessions).toBe(2);
    expect(stats.total_skips).toBe(4);
    expect(stats.top_watched[0]).toEqual({ channel_number: 1, name: 'Tech Pulse', watch_minutes: 90 });
    expect(stats.most_skipped[0]).toEqual({ channel_number: 2, name: 'Starved Docs', skip_count: 3 });
    expect(stats.starved_channels).toHaveLength(1);
    expect(stats.starved_channels[0].name).toBe('Starved Docs');

    db.close();
  });

  it('runs Director review, posts plain HTTP Discord webhook with direct link, saves pending draft, and leaves live M3U/XMLTV untouched', async () => {
    const { app, db, streamer } = await buildServer({
      config: { dbPath: ':memory:', port: 8484 },
      logger: false,
    });

    const now = new Date('2026-12-10T16:00:00Z');
    updateSettings(db, {
      llm_provider: 'openai',
      llm_api_key: 'test-key',
      director_review_enabled: true,
      discord_webhook_url: 'https://discord.com/api/webhooks/12345/secret-token',
      flowtube_public_url: 'http://192.168.50.50:8484',
    });

    // Seed sources, live channel, video, and tune_events
    db.prepare(
      `INSERT INTO youtube_sources (yt_channel_id, name, rss_url, uploads_per_month, avg_duration_sec, is_dormant)
       VALUES ('UC_REV_0000000000000001', 'TechTalk', 'https://yt/1', 10, 1200, 0)`,
    ).run();
    db.prepare(
      `INSERT INTO youtube_sources (yt_channel_id, name, rss_url, uploads_per_month, avg_duration_sec, is_dormant)
       VALUES ('UC_REV_0000000000000002', 'SleepyVlogs', 'https://yt/2', 0.2, 600, 1)`,
    ).run();
    db.prepare("INSERT INTO tv_channels (channel_number, name) VALUES (1, 'Live Tech')").run();
    db.prepare("INSERT INTO tv_channels (channel_number, name) VALUES (2, 'Sleepy Hour')").run();
    db.prepare('INSERT INTO channel_source_map (tv_channel_id, youtube_source_id) VALUES (1, 1)').run();
    db.prepare('INSERT INTO channel_source_map (tv_channel_id, youtube_source_id) VALUES (2, 2)').run();
    db.prepare(
      `INSERT INTO videos (yt_video_id, youtube_source_id, title, duration_sec, published_at, bouncer_status)
       VALUES ('rev_vid_1', 1, 'Chip Architecture Breakdown', 1200, '2026-12-08T00:00:00Z', 'ok')`,
    ).run();
    db.prepare(
      `INSERT INTO tune_events (tv_channel_id, started_at, ended_at, duration_sec, is_surf_flip)
       VALUES (1, '2026-12-09T20:00:00Z', '2026-12-09T20:45:00Z', 2700, 0)`,
    ).run();
    db.prepare(
      `INSERT INTO tune_events (tv_channel_id, started_at, ended_at, duration_sec, is_surf_flip)
       VALUES (2, '2026-12-09T21:00:00Z', '2026-12-09T21:00:07Z', 7, 1)`,
    ).run();

    await app.inject({ method: 'POST', url: '/api/schedule/rebuild', payload: {} });
    const m3uBefore = (await app.inject({ method: 'GET', url: '/playlist.m3u' })).body;
    const epgBefore = (await app.inject({ method: 'GET', url: '/epg.xml' })).body;

    expect(isRatingsReviewDue(db, now)).toBe(true);

    let capturedWebhookUrl = '';
    let capturedWebhookPayload: DiscordWebhookPayload | null = null;

    const mockFetch = (async (url: string, init?: RequestInit) => {
      if (url.includes('/chat/completions')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    ratings_memo:
                      "Sweeps week is in, chief: Live Tech pulled 45 solid minutes while Sleepy Hour got flipped past in 7 seconds flat.\nSleepy Hour is starving at 0.2 uploads/month — let's move that dormant feed to Channel 999 Public Access and keep your dial punchy.\nDraft's sitting on your desk whenever you want to pull the trigger.",
                    has_changes: true,
                    channels: [
                      {
                        channel_number: 1,
                        name: 'Live Tech',
                        vibe: 'Sharp hardware & tech analysis',
                        rewrite_titles: false,
                        loop_pool: true,
                        repeat_cooldown_hours: 24,
                        broadcast_start_hour: null,
                        broadcast_end_hour: null,
                        source_ids: [1],
                        rationale: 'Your clear ratings winner.',
                      },
                      {
                        channel_number: 999,
                        name: 'Public Access',
                        vibe: 'Dormant archive',
                        rewrite_titles: false,
                        loop_pool: true,
                        repeat_cooldown_hours: 72,
                        broadcast_start_hour: null,
                        broadcast_end_hour: null,
                        source_ids: [2],
                        rationale: 'Moves upload-starved dormant feed off prime dial.',
                      },
                    ],
                  }),
                },
              },
            ],
          }),
        };
      }
      if (url.includes('discord.com/api/webhooks')) {
        capturedWebhookUrl = url;
        capturedWebhookPayload = JSON.parse(String(init?.body ?? '{}')) as DiscordWebhookPayload;
        return { ok: true, status: 204 };
      }
      return { ok: false, status: 404 };
    }) as unknown as typeof fetch;

    const result = await runDirectorRatingsReview(db, { now, fetchFn: mockFetch });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');

    // Discord webhook POST verified
    expect(result.webhookSent).toBe(true);
    expect(result.webhookStatus).toBe(204);
    expect(capturedWebhookUrl).toBe('https://discord.com/api/webhooks/12345/secret-token');
    expect(capturedWebhookPayload).not.toBeNull();
    expect(capturedWebhookPayload!.username).toBe('FlowTube TV Director');
    expect(capturedWebhookPayload!.content).toContain(
      `http://192.168.50.50:8484/?tab=channels&director=1&draft=${result.draft!.id}`,
    );
    expect(capturedWebhookPayload!.embeds[0].description).toContain('Sweeps week is in');

    // Pending draft saved with kind = 'ratings_review'
    expect(result.draft).not.toBeNull();
    expect(result.draft!.kind).toBe('ratings_review');
    expect(result.draft!.status).toBe('pending');
    expect(listDirectorDrafts(db)[0].id).toBe(result.draft!.id);

    // Live M3U & XMLTV remain completely untouched until explicit approval
    expect((await app.inject({ method: 'GET', url: '/playlist.m3u' })).body).toBe(m3uBefore);
    expect((await app.inject({ method: 'GET', url: '/epg.xml' })).body).toBe(epgBefore);

    // 14-day schedule gate: NOT due 5 days later, DUE 14 days later
    const fiveDaysLater = new Date(now.getTime() + 5 * 86400 * 1000);
    const fourteenDaysLater = new Date(now.getTime() + 14 * 86400 * 1000);
    expect(isRatingsReviewDue(db, fiveDaysLater)).toBe(false);
    expect(isRatingsReviewDue(db, fourteenDaysLater)).toBe(true);

    // Disabled toggle suppresses scheduled runs
    updateSettings(db, { director_review_enabled: false });
    expect(isRatingsReviewDue(db, fourteenDaysLater)).toBe(false);

    streamer.stopAll();
    await app.close();
    db.close();
  });

  it('reads DISCORD_WEBHOOK_URL and FLOWTUBE_PUBLIC_URL from env vars when DB settings are empty', () => {
    const db = openDatabase(':memory:');
    const prevWh = process.env.DISCORD_WEBHOOK_URL;
    const prevPub = process.env.FLOWTUBE_PUBLIC_URL;
    try {
      process.env.DISCORD_WEBHOOK_URL = 'https://discord.com/api/webhooks/env/token';
      process.env.FLOWTUBE_PUBLIC_URL = 'http://tower.local:8484/';
      const s = getSettings(db);
      expect(s.discord_webhook_url).toBe('https://discord.com/api/webhooks/env/token');
      expect(s.flowtube_public_url).toBe('http://tower.local:8484');
    } finally {
      if (prevWh === undefined) delete process.env.DISCORD_WEBHOOK_URL;
      else process.env.DISCORD_WEBHOOK_URL = prevWh;
      if (prevPub === undefined) delete process.env.FLOWTUBE_PUBLIC_URL;
      else process.env.FLOWTUBE_PUBLIC_URL = prevPub;
      db.close();
    }
  });
});
