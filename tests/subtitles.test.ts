import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../src/db/index.js';
import { getSettings, updateSettings } from '../src/services/settings.js';
import {
  buildSubtitleVfFilter,
  escapeSubtitleFilterPath,
  parseSubtitleLanguageOrder,
  pickBestPlexSubtitle,
  pickDownloadedYoutubeSub,
  resolvePlexSubtitleFile,
} from '../src/services/subtitles.js';
import { buildFfmpegArgs } from '../src/services/streamer.js';
import type { ScheduleSlotRow } from '../src/db/index.js';

describe('Global Subtitles — Language Priority, Plex/YouTube Resolution & FFmpeg Filter', () => {
  it('picks English first with Danish fallback, ignoring image-based PGS and preferring external full tracks', () => {
    expect(parseSubtitleLanguageOrder('eng,dan')).toEqual(['eng', 'dan']);
    expect(parseSubtitleLanguageOrder('dan,eng')).toEqual(['dan', 'eng']);

    // No English text track (only PGS English + embedded Danish SRT) -> falls back to Danish SRT
    const fallbackDan = pickBestPlexSubtitle(
      [
        { streamType: 1 },
        { streamType: 2, languageCode: 'eng' },
        { streamType: 3, codec: 'pgs', languageCode: 'eng' },
        { streamType: 3, codec: 'srt', languageCode: 'dan', language: 'Dansk' },
        { streamType: 3, codec: 'srt', languageCode: 'swe' },
      ],
      'eng,dan',
    );
    expect(fallbackDan).toEqual({
      kind: 'embedded',
      lang: 'dan',
      codec: 'srt',
      key: undefined,
      subStreamIndex: 1,
    });

    // External English sidecar beats forced embedded English and Danish
    const externalEng = pickBestPlexSubtitle(
      [
        { streamType: 3, codec: 'srt', languageCode: 'eng', forced: true },
        { streamType: 3, codec: 'srt', languageCode: 'eng', key: '/library/streams/555' },
        { streamType: 3, codec: 'srt', languageCode: 'dan', key: '/library/streams/556' },
      ],
      'eng,dan',
    );
    expect(externalEng).toEqual({
      kind: 'external',
      lang: 'eng',
      codec: 'srt',
      key: '/library/streams/555',
      subStreamIndex: 1,
    });
  });

  it('downloads and caches Plex external sidecar subtitles via HTTP', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-subs-'));
    try {
      const mockFetch = vi.fn(async () => new Response('1\n00:00:01,000 --> 00:00:03,000\nHello!\n', { status: 200 })) as unknown as typeof fetch;

      const first = await resolvePlexSubtitleFile({
        cacheDir: tmpDir,
        ratingKey: '9001',
        mediaUrl: 'http://plex.local:32400/library/parts/1/file.mkv?X-Plex-Token=tok',
        plexBaseUrl: 'http://plex.local:32400',
        plexToken: 'tok',
        streams: [{ streamType: 3, codec: 'srt', languageCode: 'eng', key: '/library/streams/77' }],
        langPref: 'eng,dan',
        fetchFn: mockFetch,
      });
      expect(first).toBeTruthy();
      expect(fs.readFileSync(first!, 'utf8')).toContain('Hello!');
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // Second call hits tmpfs cache without fetching again
      const second = await resolvePlexSubtitleFile({
        cacheDir: tmpDir,
        ratingKey: '9001',
        mediaUrl: 'http://plex.local:32400/library/parts/1/file.mkv?X-Plex-Token=tok',
        plexBaseUrl: 'http://plex.local:32400',
        plexToken: 'tok',
        streams: [{ streamType: 3, codec: 'srt', languageCode: 'eng', key: '/library/streams/77' }],
        langPref: 'eng,dan',
        fetchFn: mockFetch,
      });
      expect(second).toBe(first);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('picks YouTube downloaded VTT respecting English -> Danish fallback order', () => {
    expect(
      pickDownloadedYoutubeSub(
        ['dl-1.da.vtt', 'dl-1.en-orig.vtt', 'dl-1.en.vtt'],
        'dl-1',
        ['eng', 'dan'],
      ),
    ).toBe('dl-1.en.vtt');

    expect(
      pickDownloadedYoutubeSub(['dl-1.da.vtt', 'dl-1.fr.vtt'], 'dl-1', ['eng', 'dan']),
    ).toBe('dl-1.da.vtt');
  });

  it('escapes subtitle paths, shifts PTS when seeking, and injects filter into buildFfmpegArgs', () => {
    expect(escapeSubtitleFilterPath("/tmp/sub's:file[1].vtt")).toBe("/tmp/sub\\'s\\:file\\[1\\].vtt");
    expect(buildSubtitleVfFilter('/tmp/sub.vtt', 0)).toContain("subtitles='/tmp/sub.vtt'");
    expect(buildSubtitleVfFilter('/tmp/sub.vtt', 0)).not.toContain('setpts=');

    const shifted = buildSubtitleVfFilter('/tmp/sub.srt', 1400);
    expect(shifted).toMatch(/^setpts=PTS\+1400\/TB,subtitles='\/tmp\/sub\.srt'.*,setpts=PTS-STARTPTS$/);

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
    const args = buildFfmpegArgs({
      slot,
      seekOffsetSec: 320,
      remainingSec: 2000,
      sourceUrls: ['http://plex.local:32400/file.mkv'],
      subtitlePath: '/tmp/flowtube-cache/subs/plex-4907-dan.srt',
    });
    const vfIdx = args.indexOf('-vf');
    expect(vfIdx).toBeGreaterThan(-1);
    expect(args[vfIdx + 1]).toContain("setpts=PTS+320/TB,subtitles='/tmp/flowtube-cache/subs/plex-4907-dan.srt'");
    expect(args[vfIdx + 1]).toContain('setpts=PTS-STARTPTS');
  });

  it('persists global subtitle settings with sensible defaults', () => {
    const db = openDatabase(':memory:');
    const defaults = getSettings(db);
    expect(defaults.subtitles_enabled).toBe(false);
    expect(defaults.subtitles_language).toBe('eng,dan');
    expect(defaults.subtitles_youtube_mode).toBe('auto');

    const updated = updateSettings(db, {
      subtitles_enabled: true,
      subtitles_language: 'dan,eng',
      subtitles_youtube_mode: 'manual',
    });
    expect(updated.subtitles_enabled).toBe(true);
    expect(updated.subtitles_language).toBe('dan,eng');
    expect(updated.subtitles_youtube_mode).toBe('manual');
    db.close();
  });
});
