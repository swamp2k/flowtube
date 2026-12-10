import { describe, expect, it } from 'vitest';
import { openDatabase, type ScheduleSlotRow } from '../src/db/index.js';
import { rebuildAllSchedules } from '../src/services/scheduler.js';
import { updateSettings } from '../src/services/settings.js';

describe('Channel & Scheduling Engine', () => {
  it('enforces dayparts, excludes blocked videos, and banishes graveyard videos to after 01:00', async () => {
    const db = openDatabase(':memory:');

    // Create source + channel
    db.prepare(
      "INSERT INTO youtube_sources (yt_channel_id, name, rss_url) VALUES ('UC1111111111111111111111', 'TechSrc', 'https://example.com')",
    ).run();
    db.prepare("INSERT INTO tv_channels (channel_number, name) VALUES (101, 'Tech TV')").run();
    db.prepare('INSERT INTO channel_source_map (tv_channel_id, youtube_source_id) VALUES (1, 1)').run();

    // Morning daypart: 08:00-12:00 only short videos <= 15m (900s)
    db.prepare(
      `INSERT INTO dayparts (tv_channel_id, name, start_time, end_time, min_duration_sec, max_duration_sec, min_vote_ratio)
       VALUES (1, 'Morning', '08:00', '12:00', 0, 900, 0.0)`,
    ).run();

    // Seed videos: short ok, long ok, graveyard, blocked
    const ins = db.prepare(
      `INSERT INTO videos (yt_video_id, youtube_source_id, title, duration_sec, published_at, ryd_ratio, bouncer_status)
       VALUES (?, 1, ?, ?, '2026-10-01T00:00:00Z', ?, ?)`,
    );
    ins.run('short_ok', 'Short Video', 600, 0.95, 'ok');
    ins.run('long_ok', 'Long Video', 3600, 0.95, 'ok');
    ins.run('grave_vid', 'Graveyard Video', 900, 0.50, 'graveyard');
    ins.run('blocked_vid', 'Blocked Video', 600, 0.20, 'blocked');

    // Start at local 08:00
    const start = new Date();
    start.setHours(8, 0, 0, 0);

    await rebuildAllSchedules(db, { now: start, horizonHours: 24 });

    const slots = db
      .prepare('SELECT * FROM schedule_slots WHERE tv_channel_id = 1 ORDER BY start_time ASC')
      .all() as ScheduleSlotRow[];

    expect(slots.length).toBeGreaterThan(5);

    // Blocked video must NEVER appear
    expect(slots.some((s) => s.external_id === 'blocked_vid')).toBe(false);

    // First slot at 08:00 must honor Morning daypart (<= 900s -> short_ok)
    expect(slots[0].external_id).toBe('short_ok');

    // Graveyard video must NEVER appear before 01:00 (between 05:00 and 01:00)
    const daytimeGraveyard = slots.filter((s) => {
      if (s.external_id !== 'grave_vid') return false;
      const h = new Date(s.start_time).getHours();
      return h >= 5 || h < 1;
    });
    expect(daytimeGraveyard).toHaveLength(0);

    // Maintenance window 04:00-05:00 must be present
    const maintSlots = slots.filter((s) => s.item_type === 'maintenance');
    expect(maintSlots.length).toBeGreaterThanOrEqual(1);
    expect(new Date(maintSlots[0].end_time).getHours()).toBe(5);
    expect(new Date(maintSlots[0].end_time).getMinutes()).toBe(0);

    db.close();
  });

  it('lets post-prime-time Jellyfin movie overrun into maintenance window and realigns at 05:00', async () => {
    const db = openDatabase(':memory:');
    updateSettings(db, {
      jellyfin_url: 'http://jellyfin.local:8096',
      jellyfin_api_key: 'test-key',
      maintenance_enabled: true,
      maintenance_start: '04:00',
      maintenance_end: '05:00',
    });

    db.prepare(
      `INSERT INTO tv_channels (channel_number, name, post_prime_source, post_prime_config, post_prime_start, allow_movie_overrun)
       VALUES (102, 'Sci-Fi Late', 'library_genre', '{"library_id":"lib1","genre":"Sci-Fi"}', '03:00', 1)`,
    ).run();

    // Mock Jellyfin returning a 90-minute movie (5400s): starts at 03:00, ends at 04:30 (overruns 04:00!)
    const mockFetch = (async () => ({
      ok: true,
      json: async () => ({
        Items: [
          {
            Id: 'jf_movie_1',
            Name: 'Blade Runner',
            Overview: 'Classic sci-fi',
            RunTimeTicks: 5400 * 10_000_000,
          },
        ],
      }),
    })) as unknown as typeof fetch;

    const start = new Date();
    start.setHours(3, 0, 0, 0);

    await rebuildAllSchedules(db, { now: start, horizonHours: 4, fetchFn: mockFetch });

    const slots = db
      .prepare('SELECT * FROM schedule_slots WHERE tv_channel_id = 1 ORDER BY start_time ASC')
      .all() as ScheduleSlotRow[];

    expect(slots[0].item_type).toBe('jellyfin_movie');
    expect(slots[0].title).toBe('Blade Runner');
    expect(slots[0].duration_sec).toBe(5400); // Full movie, NOT cut at 04:00!
    expect(new Date(slots[0].end_time).getHours()).toBe(4);
    expect(new Date(slots[0].end_time).getMinutes()).toBe(30);

    // Maintenance absorbs 04:30 -> 05:00
    expect(slots[1].item_type).toBe('maintenance');
    expect(new Date(slots[1].start_time).getHours()).toBe(4);
    expect(new Date(slots[1].start_time).getMinutes()).toBe(30);
    expect(new Date(slots[1].end_time).getHours()).toBe(5);
    expect(new Date(slots[1].end_time).getMinutes()).toBe(0);

    db.close();
  });

  it('schedules post-prime-time Plex movies with overrun protection', async () => {
    const db = openDatabase(':memory:');
    updateSettings(db, {
      plex_url: 'http://192.168.50.50:32400',
      plex_token: 'plex-test-token',
      maintenance_enabled: true,
      maintenance_start: '04:00',
      maintenance_end: '05:00',
    });

    db.prepare(
      `INSERT INTO tv_channels (channel_number, name, post_prime_source, post_prime_config, post_prime_start, allow_movie_overrun)
       VALUES (103, 'Plex Late Night', 'plex_library_genre', '{"library_id":"1","genre":"Sci-Fi"}', '03:00', 1)`,
    ).run();

    const mockFetch = (async (url: string) => {
      if (url.includes('/genre')) {
        return {
          ok: true,
          json: async () => ({ MediaContainer: { Directory: [{ key: '42', title: 'Sci-Fi' }] } }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          MediaContainer: {
            Metadata: [
              {
                ratingKey: '999',
                title: 'Arrival',
                summary: 'First contact sci-fi',
                duration: 5400 * 1000,
                thumb: '/library/metadata/999/thumb/1',
              },
            ],
          },
        }),
      };
    }) as unknown as typeof fetch;

    const start = new Date();
    start.setHours(3, 0, 0, 0);

    await rebuildAllSchedules(db, { now: start, horizonHours: 4, fetchFn: mockFetch });

    const slots = db
      .prepare('SELECT * FROM schedule_slots WHERE tv_channel_id = 1 ORDER BY start_time ASC')
      .all() as ScheduleSlotRow[];

    expect(slots[0].item_type).toBe('plex_movie');
    expect(slots[0].external_id).toBe('999');
    expect(slots[0].title).toBe('Arrival');
    expect(slots[0].duration_sec).toBe(5400);
    expect(slots[1].item_type).toBe('maintenance');

    db.close();
  });
});
