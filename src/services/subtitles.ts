import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { SubtitleLanguagePref, YoutubeSubtitleMode } from './settings.js';
import type { PlexStreamItem } from './plex.js';

const execFileAsync = promisify(execFile);

const TEXT_SUBTITLE_CODECS = new Set([
  'srt',
  'subrip',
  'ass',
  'ssa',
  'webvtt',
  'vtt',
  'mov_text',
  'text',
  'tx3g',
]);

const SUBTITLE_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const NEGATIVE_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

const inFlightResolutions = new Map<string, Promise<string | null>>();

export interface SelectedPlexSubtitle {
  kind: 'external' | 'embedded';
  lang: 'eng' | 'dan';
  codec: string;
  key?: string;
  /** 0-based index among all subtitle streams (streamType === 3) for `0:s:<idx>` */
  subStreamIndex: number;
}

export function parseSubtitleLanguageOrder(pref: SubtitleLanguagePref): Array<'eng' | 'dan'> {
  switch (pref) {
    case 'eng':
      return ['eng'];
    case 'dan':
      return ['dan'];
    case 'dan,eng':
      return ['dan', 'eng'];
    case 'eng,dan':
    default:
      return ['eng', 'dan'];
  }
}

function matchesSubtitleLang(stream: PlexStreamItem, target: 'eng' | 'dan'): boolean {
  const code = (stream.languageCode ?? '').toLowerCase();
  const tag = (stream.languageTag ?? '').toLowerCase();
  const lang = (stream.language ?? '').toLowerCase();
  if (target === 'eng') {
    return code === 'eng' || tag === 'en' || tag.startsWith('en-') || lang === 'english';
  }
  return (
    code === 'dan' ||
    tag === 'da' ||
    tag.startsWith('da-') ||
    lang === 'danish' ||
    lang === 'dansk'
  );
}

/**
 * Choose the best text-based subtitle stream from a Plex part's `Stream[]` list
 * respecting language priority (e.g. English -> Danish), preferring full (non-forced)
 * and external sidecar tracks over embedded tracks.
 */
export function pickBestPlexSubtitle(
  streams: PlexStreamItem[] | undefined,
  langPref: SubtitleLanguagePref,
): SelectedPlexSubtitle | null {
  if (!streams || streams.length === 0) return null;
  const allSubs = streams.filter((s) => s.streamType === 3);
  if (allSubs.length === 0) return null;

  const langOrder = parseSubtitleLanguageOrder(langPref);
  for (const targetLang of langOrder) {
    const candidates: Array<{ stream: PlexStreamItem; subIdx: number; score: number }> = [];
    for (let i = 0; i < allSubs.length; i++) {
      const s = allSubs[i];
      const codec = (s.codec ?? '').toLowerCase();
      if (!TEXT_SUBTITLE_CODECS.has(codec)) continue;
      if (!matchesSubtitleLang(s, targetLang)) continue;

      let score = 0;
      if (s.key) score += 20; // External sidecar = instant 5ms HTTP fetch
      if (!s.forced) score += 10; // Prefer full subtitles over forced-only
      if (s.default) score += 2;
      if (codec === 'srt' || codec === 'subrip' || codec === 'webvtt' || codec === 'vtt') score += 1;
      candidates.push({ stream: s, subIdx: i, score });
    }

    if (candidates.length > 0) {
      candidates.sort((a, b) => b.score - a.score);
      const best = candidates[0];
      return {
        kind: best.stream.key ? 'external' : 'embedded',
        lang: targetLang,
        codec: (best.stream.codec ?? 'srt').toLowerCase(),
        key: best.stream.key,
        subStreamIndex: best.subIdx,
      };
    }
  }
  return null;
}

/**
 * Escape a local filesystem path for ffmpeg's `subtitles=` filtergraph option.
 */
export function escapeSubtitleFilterPath(filePath: string): string {
  return filePath
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;');
}

const DEFAULT_SUBTITLE_FORCE_STYLE =
  'FontName=DejaVu Sans,FontSize=20,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BackColour=&H80000000,BorderStyle=1,Outline=2,Shadow=1,MarginV=24';

/**
 * Build the ffmpeg `-vf` filter fragment that burns subtitles in sync with `-ss <seekOffsetSec>`.
 * Pre-input `-ss` resets decoded video PTS to 0, so we temporarily shift PTS forward by
 * `seekOffsetSec` while libass renders the cues, then reset PTS back to 0.
 */
export function buildSubtitleVfFilter(filePath: string, seekOffsetSec: number): string {
  const escaped = escapeSubtitleFilterPath(filePath);
  const subFilter = `subtitles='${escaped}':force_style='${DEFAULT_SUBTITLE_FORCE_STYLE}'`;
  const seek = Math.max(0, Math.floor(seekOffsetSec));
  if (seek > 0) {
    return `setpts=PTS+${seek}/TB,${subFilter},setpts=PTS-STARTPTS`;
  }
  return subFilter;
}

function ensureSubsDir(cacheDir: string): string {
  const dir = path.join(cacheDir, 'subs');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function isFreshFile(filePath: string, ttlMs: number): boolean {
  try {
    const stat = fs.statSync(filePath);
    return Date.now() - stat.mtimeMs < ttlMs;
  } catch {
    return false;
  }
}

function deduplicate<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const existing = inFlightResolutions.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const promise = fn().finally(() => {
    inFlightResolutions.delete(key);
  });
  inFlightResolutions.set(key, promise as Promise<string | null>);
  return promise;
}

/**
 * Resolve & cache a local subtitle file for a Plex item (external HTTP download or embedded ffmpeg extract).
 */
export async function resolvePlexSubtitleFile(params: {
  cacheDir: string;
  ratingKey: string;
  mediaUrl: string;
  plexBaseUrl: string;
  plexToken: string;
  streams?: PlexStreamItem[];
  langPref: SubtitleLanguagePref;
  fetchFn?: typeof fetch;
}): Promise<string | null> {
  const { cacheDir, ratingKey, mediaUrl, plexBaseUrl, plexToken, streams, langPref, fetchFn = fetch } = params;
  const selected = pickBestPlexSubtitle(streams, langPref);
  if (!selected) return null;

  const subsDir = ensureSubsDir(cacheDir);
  const ext = selected.codec === 'ass' || selected.codec === 'ssa' ? 'ass' : 'srt';
  const safeKey = ratingKey.replace(/[^a-zA-Z0-9_-]/g, '_');
  const cachePath = path.join(subsDir, `plex-${safeKey}-${selected.lang}.${ext}`);

  if (isFreshFile(cachePath, SUBTITLE_CACHE_TTL_MS)) {
    return cachePath;
  }

  return deduplicate(`plex:${cachePath}`, async () => {
    const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      if (selected.kind === 'external' && selected.key) {
        const subUrl = `${plexBaseUrl}${selected.key}?X-Plex-Token=${encodeURIComponent(plexToken)}`;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8000);
        const res = await fetchFn(subUrl, { signal: controller.signal });
        clearTimeout(timer);
        if (!res.ok) return null;
        const text = await res.text();
        if (!text.trim()) return null;
        fs.writeFileSync(tmpPath, text, 'utf8');
        fs.renameSync(tmpPath, cachePath);
        return cachePath;
      }

      // Embedded text subtitle: extract once via ffmpeg and cache in tmpfs
      const outFmt = ext === 'ass' ? 'ass' : 'srt';
      await execFileAsync(
        'ffmpeg',
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          mediaUrl,
          '-vn',
          '-an',
          '-map',
          `0:s:${selected.subStreamIndex}`,
          '-f',
          outFmt,
          '-y',
          tmpPath,
        ],
        { timeout: 15_000, maxBuffer: 2 * 1024 * 1024 },
      );

      if (fs.existsSync(tmpPath) && fs.statSync(tmpPath).size > 0) {
        fs.renameSync(tmpPath, cachePath);
        return cachePath;
      }
      return null;
    } catch {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup errors
      }
      return null;
    }
  });
}

function ytSubLangCodes(langOrder: Array<'eng' | 'dan'>): string {
  const parts: string[] = [];
  for (const lang of langOrder) {
    if (lang === 'eng') parts.push('en', 'en-US', 'en-GB', 'en-orig');
    else if (lang === 'dan') parts.push('da', 'da-DK');
  }
  return parts.join(',');
}

/**
 * Pick the highest-priority downloaded `.vtt` file produced by yt-dlp for `prefix`.
 */
export function pickDownloadedYoutubeSub(
  files: string[],
  prefix: string,
  langOrder: Array<'eng' | 'dan'>,
): string | null {
  const matching = files.filter((f) => f.startsWith(`${prefix}.`) && f.endsWith('.vtt'));
  if (matching.length === 0) return null;

  for (const lang of langOrder) {
    const tagPrefix = lang === 'eng' ? 'en' : 'da';
    const hits = matching.filter((f) => {
      const mid = f.slice(prefix.length + 1, -4).toLowerCase(); // between `<prefix>.` and `.vtt`
      return mid === tagPrefix || mid.startsWith(`${tagPrefix}-`) || mid.startsWith(`${tagPrefix}_`);
    });
    if (hits.length > 0) {
      // Prefer shortest/cleanest tag (e.g. `.en.vtt` over `.en-orig.vtt`)
      hits.sort((a, b) => a.length - b.length);
      return hits[0];
    }
  }
  return matching[0];
}

/**
 * Resolve & cache a local WebVTT subtitle file for a YouTube VOD via `yt-dlp`.
 */
export async function resolveYoutubeSubtitleFile(params: {
  cacheDir: string;
  videoId: string;
  langPref: SubtitleLanguagePref;
  mode: YoutubeSubtitleMode;
}): Promise<string | null> {
  const { cacheDir, videoId, langPref, mode } = params;
  if (mode === 'off') return null;

  const subsDir = ensureSubsDir(cacheDir);
  const safeId = videoId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const langKey = langPref.replace(',', '_');
  const cachePath = path.join(subsDir, `yt-${safeId}-${langKey}-${mode}.vtt`);
  const nonePath = path.join(subsDir, `yt-${safeId}-${langKey}-${mode}.none`);

  if (isFreshFile(cachePath, SUBTITLE_CACHE_TTL_MS)) {
    return cachePath;
  }
  if (isFreshFile(nonePath, NEGATIVE_CACHE_TTL_MS)) {
    return null;
  }

  return deduplicate(`yt:${cachePath}`, async () => {
    const langOrder = parseSubtitleLanguageOrder(langPref);
    const tmpPrefix = `dl-${safeId}-${process.pid}-${Date.now()}`;
    const outTemplate = path.join(subsDir, `${tmpPrefix}.%(ext)s`);

    const args = [
      '--no-playlist',
      '--no-warnings',
      '--skip-download',
      '--write-subs',
      ...(mode === 'auto' ? ['--write-auto-subs'] : []),
      '--sub-langs',
      ytSubLangCodes(langOrder),
      '--sub-format',
      'vtt',
      '-o',
      outTemplate,
      `https://www.youtube.com/watch?v=${videoId}`,
    ];

    try {
      await execFileAsync('yt-dlp', args, { timeout: 12_000, maxBuffer: 4 * 1024 * 1024 });
      const files = fs.readdirSync(subsDir);
      const picked = pickDownloadedYoutubeSub(files, tmpPrefix, langOrder);
      // Clean up all temp downloads after moving the winner
      if (picked) {
        fs.renameSync(path.join(subsDir, picked), cachePath);
      } else {
        fs.writeFileSync(nonePath, '', 'utf8');
      }
      for (const f of files) {
        if (f.startsWith(`${tmpPrefix}.`) && f !== picked) {
          try {
            fs.unlinkSync(path.join(subsDir, f));
          } catch {
            // ignore
          }
        }
      }
      return picked ? cachePath : null;
    } catch {
      try {
        for (const f of fs.readdirSync(subsDir)) {
          if (f.startsWith(`${tmpPrefix}.`)) {
            fs.unlinkSync(path.join(subsDir, f));
          }
        }
      } catch {
        // ignore
      }
      return null;
    }
  });
}
