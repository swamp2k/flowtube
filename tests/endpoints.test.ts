import { describe, expect, it } from 'vitest';
import { buildServer } from '../src/index.js';
import { buildFfmpegArgs, resolveEffectiveHwAccel } from '../src/services/streamer.js';

describe('Tuner, HDHomeRun, and REST API endpoints', () => {
  it('serves M3U, XMLTV, HDHomeRun discovery/lineup, and CRUD API', async () => {
    const { app, db, streamer } = await buildServer({
      config: { dbPath: ':memory:', port: 8484 },
      logger: false,
    });

    // Import a channel via CSV
    const importRes = await app.inject({
      method: 'POST',
      url: '/api/sources/import',
      payload: {
        mode: 'csv',
        content: 'Channel Id,Channel Url,Channel Title\nUCBJycsmduvYEL83R_U4JriQ,https://youtube.com/channel/UCBJycsmduvYEL83R_U4JriQ,MKBHD',
      },
    });
    expect(importRes.statusCode).toBe(200);
    expect(importRes.json().added).toBe(1);

    // Seed a video for that source
    db.prepare(
      `INSERT INTO videos (yt_video_id, youtube_source_id, title, duration_sec, published_at, bouncer_status)
       VALUES ('abc12345678', 1, 'Smartphone Review', 720, '2026-10-01T00:00:00Z', 'ok')`,
    ).run();

    // Create TV channel assigned to source 1
    const chRes = await app.inject({
      method: 'POST',
      url: '/api/channels',
      payload: { channel_number: 101, name: 'Tech Network', sourceIds: [1] },
    });
    expect(chRes.statusCode).toBe(201);

    // Rebuild EPG
    const rebuildRes = await app.inject({ method: 'POST', url: '/api/schedule/rebuild', payload: {} });
    expect(rebuildRes.statusCode).toBe(200);
    expect(rebuildRes.json().slotsCreated).toBeGreaterThan(0);

    // Check /playlist.m3u
    const m3u = await app.inject({ method: 'GET', url: '/playlist.m3u', headers: { host: 'tower:8484' } });
    expect(m3u.statusCode).toBe(200);
    expect(m3u.body).toContain('#EXTM3U');
    expect(m3u.body).toContain('tvg-chno="101"');
    expect(m3u.body).toContain('http://tower:8484/stream/1');

    // Check /epg.xml
    const epg = await app.inject({ method: 'GET', url: '/epg.xml' });
    expect(epg.statusCode).toBe(200);
    expect(epg.body).toContain('<channel id="flowtube.101">');
    expect(epg.body).toContain('<title lang="en">Smartphone Review</title>');

    // Check HDHomeRun endpoints for Plex
    const discover = await app.inject({ method: 'GET', url: '/discover.json', headers: { host: 'tower:8484' } });
    expect(discover.statusCode).toBe(200);
    expect(discover.json().FriendlyName).toBe('FlowTube');
    expect(discover.json().LineupURL).toBe('http://tower:8484/lineup.json');

    const lineup = await app.inject({ method: 'GET', url: '/lineup.json', headers: { host: 'tower:8484' } });
    expect(lineup.statusCode).toBe(200);
    expect(lineup.json()).toEqual([
      { GuideNumber: '101', GuideName: 'Tech Network', URL: 'http://tower:8484/stream/1' },
    ]);

    const status = await app.inject({ method: 'GET', url: '/api/status' });
    expect(status.statusCode).toBe(200);
    expect(status.json().channels[0].currentSlot.title).toBe('Smartphone Review');

    streamer.stopAll();
    await app.close();
    db.close();
  });

  it('builds ffmpeg args with pre-input seek_offset for zero-drift playback', () => {
    const args = buildFfmpegArgs({
      slot: {
        id: 1,
        tv_channel_id: 1,
        item_type: 'youtube',
        external_id: 'abc123',
        title: 'Test',
        description: null,
        thumbnail_url: null,
        start_time: '2026-10-01T10:00:00.000Z',
        end_time: '2026-10-01T10:15:00.000Z',
        duration_sec: 900,
      },
      seekOffsetSec: 245,
      remainingSec: 655,
      sourceUrls: ['https://video.example/v.mp4', 'https://audio.example/a.m4a'],
    });

    const ssIndices = args.reduce<number[]>((acc, v, i) => (v === '-ss' ? [...acc, i] : acc), []);
    expect(ssIndices).toHaveLength(2);
    expect(args[ssIndices[0] + 1]).toBe('245');
    expect(args).toContain('mpegts');
    expect(args).toContain('pipe:1');
  });

  it('uses h264_nvenc when NVENC hardware acceleration is active', () => {
    expect(resolveEffectiveHwAccel('auto', { nvenc: true, vaapi: true, gpuName: 'Quadro P1000' })).toBe('nvenc');
    expect(resolveEffectiveHwAccel('auto', { nvenc: false, vaapi: true, gpuName: null })).toBe('vaapi');
    expect(resolveEffectiveHwAccel('cpu', { nvenc: true, vaapi: true, gpuName: 'Quadro P1000' })).toBe('cpu');

    const args = buildFfmpegArgs({
      slot: null,
      seekOffsetSec: 0,
      remainingSec: 30,
      sourceUrls: [],
      hwAccel: 'nvenc',
    });
    expect(args).toContain('h264_nvenc');
    expect(args).not.toContain('libx264');
  });
});
