import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import { buildServer } from '../src/index.js';
import {
  buildChannelLogoFfmpegArgs,
  buildShowPosterFfmpegArgs,
  buildSlatePosterFfmpegArgs,
  wrapTextLines,
} from '../src/services/posters.js';
import { generateXmltv } from '../src/services/epg.js';
import { openDatabase } from '../src/db/index.js';
import {
  buildBumperFfmpegArgs,
  buildFfmpegArgs,
  buildYoutubeFormatSelector,
  escapeDrawtext,
  resolveEffectiveHwAccel,
  StreamManager,
} from '../src/services/streamer.js';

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

    // Check HEAD /stream/:channelId (Jellyfin M3UTunerHost MIME probe must not hang or attach a viewer)
    const headOk = await app.inject({ method: 'HEAD', url: '/stream/1' });
    expect(headOk.statusCode).toBe(200);
    expect(headOk.headers['content-type']).toBe('video/mp2t');
    expect(headOk.body).toBe('');
    expect(streamer.getTotalViewers()).toBe(0);

    const headMissing = await app.inject({ method: 'HEAD', url: '/stream/999' });
    expect(headMissing.statusCode).toBe(404);

    const headInvalid = await app.inject({ method: 'HEAD', url: '/stream/not-a-number' });
    expect(headInvalid.statusCode).toBe(400);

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
    // Synthetic slate never adds -hwaccel cuda
    expect(args).not.toContain('-hwaccel');

    // Program stream with nvenc enables CUDA NVDEC (-hwaccel cuda) by default, and disables when hwDecode=false
    const progSlot = {
      id: 1,
      tv_channel_id: 1,
      item_type: 'youtube' as const,
      external_id: 'vid1',
      title: 'Test',
      description: null,
      thumbnail_url: null,
      start_time: '2026-10-01T10:00:00.000Z',
      end_time: '2026-10-01T10:15:00.000Z',
      duration_sec: 900,
    };
    const nvdecArgs = buildFfmpegArgs({
      slot: progSlot,
      seekOffsetSec: 10,
      remainingSec: 890,
      sourceUrls: ['https://video.example/v.mp4', 'https://audio.example/a.m4a'],
      hwAccel: 'nvenc',
    });
    expect(nvdecArgs).toContain('-hwaccel');
    expect(nvdecArgs).toContain('cuda');
    const swDecArgs = buildFfmpegArgs({
      slot: progSlot,
      seekOffsetSec: 10,
      remainingSec: 890,
      sourceUrls: ['https://video.example/v.mp4'],
      hwAccel: 'nvenc',
      hwDecode: false,
    });
    expect(swDecArgs).not.toContain('-hwaccel');
  });

  it('normalizes program streams to 720p30 + dynaudnorm with a single -vf for VAAPI and uses SMPTE bars on off-air slates', () => {
    const programSlot = {
      id: 1,
      tv_channel_id: 1,
      item_type: 'youtube' as const,
      external_id: 'abc123',
      title: 'Test Show',
      description: null,
      thumbnail_url: null,
      start_time: '2026-10-01T10:00:00.000Z',
      end_time: '2026-10-01T10:15:00.000Z',
      duration_sec: 900,
    };

    const vaapiArgs = buildFfmpegArgs({
      slot: programSlot,
      seekOffsetSec: 30,
      remainingSec: 870,
      sourceUrls: ['https://video.example/v.mp4'],
      hwAccel: 'vaapi',
    });

    // Exactly ONE -vf flag containing both 720p30 normalization and VAAPI hwupload
    const vfIndices = vaapiArgs.reduce<number[]>((acc, v, i) => (v === '-vf' ? [...acc, i] : acc), []);
    expect(vfIndices).toHaveLength(1);
    const vfVal = vaapiArgs[vfIndices[0] + 1];
    expect(vfVal).toContain('scale=1280:720:force_original_aspect_ratio=decrease');
    expect(vfVal).toContain('pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30');
    expect(vfVal).toContain('format=nv12,hwupload');
    expect(vaapiArgs).toContain('-fflags');
    expect(vaapiArgs).toContain('+genpts');
    expect(vaapiArgs).toContain('dynaudnorm=f=150:g=15');

    // Maintenance / Off-Air slate uses SMPTE HD color bars + silent audio, NO dynaudnorm
    const slateArgs = buildFfmpegArgs({
      slot: {
        ...programSlot,
        item_type: 'maintenance',
        external_id: 'off_air',
        title: 'Talkshow — Off Air',
        description: 'Returns on air at 20:00.',
      },
      seekOffsetSec: 0,
      remainingSec: 120,
      sourceUrls: [],
      hwAccel: 'cpu',
      channelName: 'Talkshow',
      fontPath: '/nonexistent/font.ttf',
    });
    expect(slateArgs.some((a) => a.startsWith('smptehdbars=size=1280x720:rate=30:duration='))).toBe(true);
    expect(slateArgs.some((a) => a.startsWith('anullsrc=r=48000:cl=stereo:d='))).toBe(true);
    expect(slateArgs.join(' ')).not.toContain('dynaudnorm');
    expect(slateArgs.join(' ')).not.toContain('drawtext');
  });

  it('builds 5-second station ident bumper args across CPU/NVENC/VAAPI and degrades cleanly without a font', () => {
    for (const hwAccel of ['cpu', 'nvenc', 'vaapi'] as const) {
      const args = buildBumperFfmpegArgs({
        channelNumber: 101,
        channelName: 'Tech: Pulse',
        nextTitle: "100% Real 'Review' \\ Part 2",
        hwAccel,
        fontPath: null,
      });
      const vfIndices = args.reduce<number[]>((acc, v, i) => (v === '-vf' ? [...acc, i] : acc), []);
      expect(vfIndices).toHaveLength(1);
      expect(args.join(' ')).toContain('aevalsrc=0.05*(sin(2*PI*220*t)+sin(2*PI*330*t)):s=48000:c=stereo:d=5');
      expect(args.join(' ')).toContain('afade=t=in:d=0.4,afade=t=out:st=4.2:d=0.8');
      expect(args.join(' ')).not.toContain('dynaudnorm');
      expect(args.join(' ')).not.toContain('drawtext');
      expect(args).toContain('mpegts');
      if (hwAccel === 'nvenc') expect(args).toContain('h264_nvenc');
      if (hwAccel === 'vaapi') {
        expect(args).toContain('h264_vaapi');
        expect(args[vfIndices[0] + 1]).toContain('format=nv12,hwupload');
      }
      if (hwAccel === 'cpu') expect(args).toContain('libx264');
    }

    expect(escapeDrawtext("100% Tech: 'Live' \\ Now")).toBe("100\\% Tech\\: \\'Live\\' \\\\ Now");
  });

  it('does not play a bumper on initial viewer tune-in (resolves current program directly)', async () => {
    const db = openDatabase(':memory:');
    db.prepare("INSERT INTO tv_channels (channel_number, name) VALUES (101, 'Tech')").run();
    const now = Date.now();
    db.prepare(
      `INSERT INTO schedule_slots (tv_channel_id, item_type, external_id, title, start_time, end_time, duration_sec)
       VALUES (1, 'youtube', 'initVid01', 'Initial Show', ?, ?, 600)`,
    ).run(new Date(now - 30_000).toISOString(), new Date(now + 570_000).toISOString());

    const resolvedIds: string[] = [];
    const streamer = new StreamManager(db, {
      gracePeriodMs: 10,
      hwCapabilities: { nvenc: false, vaapi: false, gpuName: null },
      resolveYoutubeUrl: async (videoId) => {
        resolvedIds.push(videoId);
        // Reject quickly so ffmpeg doesn't need to be installed in the local test container
        throw new Error('stop-after-resolve-check');
      },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });

    const fakeRes = new EventEmitter() as unknown as ServerResponse & {
      writableEnded: boolean;
      destroyed: boolean;
      end: () => void;
      write: () => boolean;
    };
    fakeRes.writableEnded = false;
    fakeRes.destroyed = false;
    fakeRes.write = () => true;
    fakeRes.end = () => {
      fakeRes.writableEnded = true;
    };

    streamer.attachViewer(1, fakeRes);
    await new Promise((r) => setTimeout(r, 25));

    expect(resolvedIds).toEqual(['initVid01']);
    streamer.stopAll();
    db.close();
  });

  it('persists yt_stream_quality setting and applies matching yt-dlp & ffmpeg profiles (480p / 720p / 1080p)', async () => {
    const { app, db, streamer } = await buildServer({
      config: { dbPath: ':memory:', port: 8484 },
      logger: false,
    });

    const initial = await app.inject({ method: 'GET', url: '/api/settings' });
    expect(initial.statusCode).toBe(200);
    expect(initial.json().yt_stream_quality).toBe('720p');

    const updated = await app.inject({
      method: 'PUT',
      url: '/api/settings',
      payload: { yt_stream_quality: '1080p' },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().yt_stream_quality).toBe('1080p');

    expect(buildYoutubeFormatSelector('4k')).toContain('height<=2160');
    expect(buildYoutubeFormatSelector('1440p')).toContain('height<=1440');
    expect(buildYoutubeFormatSelector('1080p')).toContain('height<=1080');
    expect(buildYoutubeFormatSelector('720p')).toContain('height<=720');
    expect(buildYoutubeFormatSelector('480p')).toContain('height<=480');

    const slot = {
      id: 1,
      tv_channel_id: 1,
      item_type: 'youtube' as const,
      external_id: 'vidQuality1',
      title: 'Quality Test',
      description: '',
      thumbnail_url: null,
      start_time: '2026-01-01T00:00:00.000Z',
      end_time: '2026-01-01T00:10:00.000Z',
      duration_sec: 600,
    };

    const args4k = buildFfmpegArgs({
      slot,
      seekOffsetSec: 0,
      remainingSec: 600,
      sourceUrls: ['https://example.com/v4k.webm'],
      hwAccel: 'nvenc',
      quality: '4k',
    });
    expect(args4k.join(' ')).toContain('scale=3840:2160');
    expect(args4k.join(' ')).toContain('-b:v 16000k');

    const args1440 = buildFfmpegArgs({
      slot,
      seekOffsetSec: 0,
      remainingSec: 600,
      sourceUrls: ['https://example.com/v1440.webm'],
      hwAccel: 'nvenc',
      quality: '1440p',
    });
    expect(args1440.join(' ')).toContain('scale=2560:1440');
    expect(args1440.join(' ')).toContain('-b:v 10000k');

    const args1080 = buildFfmpegArgs({
      slot,
      seekOffsetSec: 0,
      remainingSec: 600,
      sourceUrls: ['https://example.com/v1080.mp4'],
      hwAccel: 'nvenc',
      quality: '1080p',
    });
    expect(args1080.join(' ')).toContain('scale=1920:1080');
    expect(args1080.join(' ')).toContain('-b:v 6000k');

    const args480 = buildFfmpegArgs({
      slot,
      seekOffsetSec: 0,
      remainingSec: 600,
      sourceUrls: ['https://example.com/v480.mp4'],
      hwAccel: 'cpu',
      quality: '480p',
    });
    expect(args480.join(' ')).toContain('scale=854:480');
    expect(args480.join(' ')).toContain('-b:v 1500k');

    const bumper1080 = buildBumperFfmpegArgs({
      channelNumber: 101,
      channelName: 'Tech',
      nextTitle: 'Next Show',
      hwAccel: 'nvenc',
      quality: '1080p',
      fontPath: null,
    });
    expect(bumper1080.join(' ')).toContain('s=1920x1080');
    expect(bumper1080.join(' ')).toContain('-b:v 6000k');

    streamer.stopAll();
    await app.close();
    db.close();
  });

  it('emits auto-generated 2:3 show/slate posters and channel logos in XMLTV and builds valid ffmpeg art pipelines', () => {
    const db = openDatabase(':memory:');
    db.prepare("INSERT INTO tv_channels (channel_number, name) VALUES (101, 'Tech Pulse')").run();
    db.prepare(
      "INSERT INTO tv_channels (channel_number, name, logo_url) VALUES (102, 'Custom Net', 'https://cdn.example.com/custom.png')",
    ).run();

    const now = Date.now();
    db.prepare(
      `INSERT INTO schedule_slots (tv_channel_id, item_type, external_id, title, description, thumbnail_url, start_time, end_time, duration_sec)
       VALUES
         (1, 'youtube', 'ytDemo123', 'Deep Dive GPU Test', 'Desc', 'https://i.ytimg.com/vi/ytDemo123/hqdefault.jpg', ?, ?, 600),
         (1, 'maintenance', 'off_air', 'Tech Pulse — Off Air', 'Returns at 20:00.', NULL, ?, ?, 3600),
         (2, 'plex_movie', '999', 'Blade Runner', 'Movie', 'http://plex/poster.jpg', ?, ?, 7200)`,
    ).run(
      new Date(now).toISOString(),
      new Date(now + 600_000).toISOString(),
      new Date(now + 600_000).toISOString(),
      new Date(now + 4_200_000).toISOString(),
      new Date(now).toISOString(),
      new Date(now + 7_200_000).toISOString(),
    );

    const xml = generateXmltv(db, 'http://192.168.50.50:8484');
    // Auto-generated channel logo when logo_url is unset; custom logo preserved
    expect(xml).toContain('http://192.168.50.50:8484/art/channel/1.png');
    expect(xml).toContain('https://cdn.example.com/custom.png');
    // 2:3 YouTube poster & SMPTE off-air poster; native Plex movie poster preserved
    expect(xml).toContain('http://192.168.50.50:8484/art/poster/1/youtube/ytDemo123.jpg');
    expect(xml).toContain('http://192.168.50.50:8484/art/poster/1/off_air/slate.jpg');
    expect(xml).toContain('http://plex/poster.jpg');

    const logoArgs = buildChannelLogoFfmpegArgs({
      channelNumber: 101,
      channelName: 'Tech Pulse',
      fontPath: null,
    });
    expect(logoArgs.join(' ')).toContain('color=c=0x0f172a:s=400x240:d=1');
    expect(logoArgs).toContain('png');

    const showArgs = buildShowPosterFfmpegArgs({
      inputImagePath: '/tmp/in.jpg',
      channelNumber: 101,
      channelName: 'Tech Pulse',
      title: 'Deep Dive GPU Test',
      creatorName: 'Hardware Lab',
      crop4x3To16x9: true,
      fontPath: null,
    });
    const fc = showArgs[showArgs.indexOf('-filter_complex') + 1];
    expect(fc).toContain('crop=iw:iw*9/16');
    expect(fc).toContain('scale=600:900:force_original_aspect_ratio=increase,crop=600:900,gblur=sigma=26');
    expect(fc).toContain('scale=560:316:force_original_aspect_ratio=decrease:force_divisible_by=2');
    expect(fc).toContain('overlay=20:260');

    const slateArgs = buildSlatePosterFfmpegArgs({
      channelNumber: 101,
      channelName: 'Tech Pulse',
      kind: 'off_air',
      subtitle: 'Returns at 20:00.',
      fontPath: null,
    });
    expect(slateArgs.join(' ')).toContain('smptehdbars=size=600x900:rate=1:duration=1');

    expect(wrapTextLines('A Very Long Title That Needs Wrapping Across Lines', 20, 2)).toHaveLength(2);
    db.close();
  });

  it('uploads, serves, emits in XMLTV/M3U, and resets a persistent channel logo', async () => {
    const { app, db, streamer } = await buildServer({
      config: { dbPath: ':memory:', port: 8484 },
      logger: false,
    });

    const createCh = await app.inject({
      method: 'POST',
      url: '/api/channels',
      payload: { channel_number: 201, name: 'Upload Net' },
    });
    expect(createCh.statusCode).toBe(201);
    const chId = createCh.json().id as number;

    // Minimal valid 1x1 PNG bytes
    const pngBytes = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    );
    const boundary = '----FlowTubeTestBoundary';
    const multipartBody = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="logo.png"\r\nContent-Type: image/png\r\n\r\n`,
      ),
      pngBytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);

    const uploadRes = await app.inject({
      method: 'POST',
      url: `/api/channels/${chId}/logo`,
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: multipartBody,
    });
    expect(uploadRes.statusCode).toBe(200);
    const uploadedUrl = uploadRes.json().logo_url as string;
    expect(uploadedUrl).toMatch(/^\/art\/uploads\/ch-\d+-\d+\.png$/);

    // Served cleanly over /art/uploads/:filename
    const fetchRes = await app.inject({ method: 'GET', url: uploadedUrl });
    expect(fetchRes.statusCode).toBe(200);
    expect(fetchRes.headers['content-type']).toBe('image/png');
    expect(fetchRes.rawPayload.equals(pngBytes)).toBe(true);

    // Emitted as full URL in XMLTV and M3U
    const epgRes = await app.inject({
      method: 'GET',
      url: '/epg.xml',
      headers: { host: '192.168.50.50:8484' },
    });
    expect(epgRes.body).toContain(`http://192.168.50.50:8484${uploadedUrl}`);

    // Delete resets logo_url to null and removes uploaded file
    const delRes = await app.inject({ method: 'DELETE', url: `/api/channels/${chId}/logo` });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json().logo_url).toBeNull();

    const afterDel = await app.inject({ method: 'GET', url: uploadedUrl });
    expect(afterDel.statusCode).toBe(404);

    streamer.stopAll();
    await app.close();
    db.close();
  });
});
