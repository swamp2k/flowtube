import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AppConfig } from '../config.js';
import { DEFAULT_FONT_PATH, escapeDrawtext, resolveFontPath } from './streamer.js';

const execFileAsync = promisify(execFile);

export const ALLOWED_LOGO_MIME_TYPES: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
};

export const LOGO_EXT_CONTENT_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
};

export const MAX_LOGO_UPLOAD_BYTES = 2 * 1024 * 1024; // 2 MB

/**
 * Resolve persistent directory for user-uploaded channel logos.
 * Stored alongside SQLite DB (e.g. /data/logos) so uploads survive container rebuilds.
 */
export function resolveLogosDir(config: Pick<AppConfig, 'dbPath' | 'cacheDir'>): string {
  const dir =
    config.dbPath && config.dbPath !== ':memory:'
      ? path.join(path.dirname(path.resolve(config.dbPath)), 'logos')
      : path.join(config.cacheDir, 'logos');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Remove any previously uploaded logo files for a channel.
 */
export function removeChannelLogoFiles(logosDir: string, channelId: number): void {
  const prefix = `ch-${channelId}-`;
  try {
    for (const entry of fs.readdirSync(logosDir)) {
      if (entry.startsWith(prefix)) {
        try {
          fs.unlinkSync(path.join(logosDir, entry));
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }
}

/**
 * Distinct 90s/modern broadcast accent colors assigned deterministically by channel number.
 */
const CHANNEL_ACCENTS = [
  '0x0ea5e9', // sky
  '0x8b5cf6', // violet
  '0x10b981', // emerald
  '0xf59e0b', // amber
  '0xf43f5e', // rose
  '0x06b6d4', // cyan
  '0xf97316', // orange
  '0x6366f1', // indigo
];

export function getChannelAccentHex(channelNumber: number): string {
  const idx = Math.abs(Math.floor(channelNumber)) % CHANNEL_ACCENTS.length;
  return CHANNEL_ACCENTS[idx];
}

/**
 * Word-wrap a title into at most `maxLines` lines of `maxCharsPerLine` characters.
 */
export function wrapTextLines(text: string, maxCharsPerLine: number, maxLines: number): string[] {
  const cleaned = text.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];
  const words = cleaned.split(' ');
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    if (!current) {
      current = word.length > maxCharsPerLine ? `${word.slice(0, maxCharsPerLine - 1)}…` : word;
    } else if (current.length + 1 + word.length <= maxCharsPerLine) {
      current = `${current} ${word}`;
    } else {
      lines.push(current);
      if (lines.length >= maxLines) {
        const lastIdx = lines.length - 1;
        if (!lines[lastIdx].endsWith('…')) {
          lines[lastIdx] = `${lines[lastIdx].slice(0, Math.max(1, maxCharsPerLine - 1))}…`;
        }
        return lines;
      }
      current = word.length > maxCharsPerLine ? `${word.slice(0, maxCharsPerLine - 1)}…` : word;
    }
  }

  if (current && lines.length < maxLines) {
    lines.push(current);
  }
  return lines;
}

export interface ChannelLogoParams {
  channelNumber: number;
  channelName: string;
  fontPath?: string | null;
}

/**
 * Build ffmpeg args to render a crisp 400x240 broadcast channel logo PNG to stdout.
 */
export function buildChannelLogoFfmpegArgs(params: ChannelLogoParams): string[] {
  const { channelNumber, channelName, fontPath } = params;
  const accent = getChannelAccentHex(channelNumber);
  const resolvedFont = resolveFontPath(fontPath ?? DEFAULT_FONT_PATH);

  const vfParts: string[] = [
    // Subtle top + left broadcast accent bars and inner border
    `drawbox=x=0:y=0:w=iw:h=10:color=${accent}:t=fill`,
    `drawbox=x=0:y=10:w=10:h=ih-10:color=${accent}:t=fill`,
    'drawbox=x=18:y=18:w=iw-36:h=ih-36:color=0x1e293b@0.9:t=2',
  ];

  if (resolvedFont) {
    const fontEsc = escapeDrawtext(resolvedFont, 256);
    const chTag = escapeDrawtext(`CH ${channelNumber}`, 16);
    const nameLines = wrapTextLines(channelName, 16, 2);

    vfParts.push(
      `drawtext=fontfile='${fontEsc}':text='${chTag}':fontcolor=${accent}:fontsize=34:x=(w-text_w)/2:y=46`,
    );

    if (nameLines.length === 1) {
      const l1 = escapeDrawtext(nameLines[0], 24);
      vfParts.push(
        `drawtext=fontfile='${fontEsc}':text='${l1}':fontcolor=white:fontsize=34:x=(w-text_w)/2:y=124`,
      );
    } else if (nameLines.length >= 2) {
      const l1 = escapeDrawtext(nameLines[0], 24);
      const l2 = escapeDrawtext(nameLines[1], 24);
      vfParts.push(
        `drawtext=fontfile='${fontEsc}':text='${l1}':fontcolor=white:fontsize=30:x=(w-text_w)/2:y=108`,
        `drawtext=fontfile='${fontEsc}':text='${l2}':fontcolor=0xe2e8f0:fontsize=30:x=(w-text_w)/2:y=148`,
      );
    }
  }

  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=c=0x0f172a:s=400x240:d=1',
    '-vf',
    vfParts.join(','),
    '-frames:v',
    '1',
    '-f',
    'image2pipe',
    '-vcodec',
    'png',
    'pipe:1',
  ];
}

export interface ShowPosterParams {
  inputImagePath: string;
  channelNumber: number;
  channelName: string;
  title: string;
  creatorName?: string;
  crop4x3To16x9?: boolean;
  fontPath?: string | null;
}

/**
 * Build ffmpeg args to composite a 600x900 (2:3) TV poster from a 16:9 YouTube thumbnail:
 * - Blurred, darkened full-bleed 2:3 background from the thumbnail
 * - Uncropped 16:9 hero thumbnail centered with a subtle frame border
 * - Top channel badge + bottom clean EPG title card
 */
export function buildShowPosterFfmpegArgs(params: ShowPosterParams): string[] {
  const {
    inputImagePath,
    channelNumber,
    channelName,
    title,
    creatorName,
    crop4x3To16x9 = false,
    fontPath,
  } = params;
  const accent = getChannelAccentHex(channelNumber);
  const resolvedFont = resolveFontPath(fontPath ?? DEFAULT_FONT_PATH);

  const preCrop = crop4x3To16x9 ? 'crop=iw:iw*9/16,' : '';

  const overlayDraws: string[] = [
    // Top header band + accent stripe
    'drawbox=x=0:y=0:w=600:h=86:color=0x090d16@0.78:t=fill',
    `drawbox=x=0:y=0:w=600:h=8:color=${accent}:t=fill`,
    // Crisp dark frame behind the 560x316 hero thumbnail (y=260; even dims for yuv420p)
    'drawbox=x=16:y=256:w=568:h=324:color=0x090d16@0.85:t=fill',
    `drawbox=x=16:y=256:w=568:h=324:color=${accent}@0.65:t=2`,
    // Bottom title card band
    'drawbox=x=0:y=630:w=600:h=270:color=0x090d16@0.82:t=fill',
    `drawbox=x=24:y=630:w=84:h=4:color=${accent}:t=fill`,
  ];

  const textDraws: string[] = [];
  if (resolvedFont) {
    const fontEsc = escapeDrawtext(resolvedFont, 256);
    const headerText = escapeDrawtext(`CH ${channelNumber}  ·  ${channelName}`, 36);
    textDraws.push(
      `drawtext=fontfile='${fontEsc}':text='${headerText}':fontcolor=0xf8fafc:fontsize=24:x=24:y=34`,
    );

    const titleLines = wrapTextLines(title, 26, 3);
    titleLines.forEach((line, idx) => {
      const escaped = escapeDrawtext(line, 32);
      const y = 660 + idx * 42;
      textDraws.push(
        `drawtext=fontfile='${fontEsc}':text='${escaped}':fontcolor=white:fontsize=30:x=24:y=${y}`,
      );
    });

    if (creatorName) {
      const creatorEsc = escapeDrawtext(creatorName, 36);
      textDraws.push(
        `drawtext=fontfile='${fontEsc}':text='${creatorEsc}':fontcolor=0x94a3b8:fontsize=20:x=24:y=842`,
      );
    }
  }

  const filterComplex = [
    `[0:v]${preCrop}split=2[bg_src][fg_src]`,
    `[bg_src]scale=600:900:force_original_aspect_ratio=increase,crop=600:900,gblur=sigma=26,eq=brightness=-0.16:saturation=1.15,${overlayDraws.join(',')}[bg]`,
    `[fg_src]scale=560:316:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=560:316:(ow-iw)/2:(oh-ih)/2:color=0x090d16[fg]`,
    `[bg][fg]overlay=20:260${textDraws.length > 0 ? `,${textDraws.join(',')}` : ''}[out]`,
  ].join(';');

  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    inputImagePath,
    '-filter_complex',
    filterComplex,
    '-map',
    '[out]',
    '-frames:v',
    '1',
    '-q:v',
    '3',
    '-f',
    'image2pipe',
    '-vcodec',
    'mjpeg',
    'pipe:1',
  ];
}

export interface SlatePosterParams {
  channelNumber: number;
  channelName: string;
  kind: 'off_air' | 'maintenance';
  subtitle?: string;
  fontPath?: string | null;
}

/**
 * Build ffmpeg args to render a 600x900 (2:3) retro SMPTE color-bar poster for Off-Air / Maintenance slots.
 */
export function buildSlatePosterFfmpegArgs(params: SlatePosterParams): string[] {
  const { channelNumber, channelName, kind, subtitle, fontPath } = params;
  const accent = getChannelAccentHex(channelNumber);
  const resolvedFont = resolveFontPath(fontPath ?? DEFAULT_FONT_PATH);

  const vfParts: string[] = [
    'eq=brightness=-0.12',
    'drawbox=x=0:y=0:w=600:h=86:color=0x090d16@0.82:t=fill',
    `drawbox=x=0:y=0:w=600:h=8:color=${accent}:t=fill`,
    'drawbox=x=36:y=320:w=528:h=260:color=0x090d16@0.86:t=fill',
    `drawbox=x=36:y=320:w=528:h=260:color=${accent}:t=3`,
  ];

  if (resolvedFont) {
    const fontEsc = escapeDrawtext(resolvedFont, 256);
    const headerText = escapeDrawtext(`CH ${channelNumber}  ·  ${channelName}`, 36);
    const mainLabel = kind === 'off_air' ? 'OFF AIR' : 'MAINTENANCE';
    const subLines = wrapTextLines(
      subtitle || (kind === 'off_air' ? 'Broadcasting resumes at scheduled airtime' : 'Daily schedule reset in progress'),
      28,
      2,
    );

    vfParts.push(
      `drawtext=fontfile='${fontEsc}':text='${headerText}':fontcolor=0xf8fafc:fontsize=24:x=24:y=34`,
      `drawtext=fontfile='${fontEsc}':text='${mainLabel}':fontcolor=white:fontsize=46:x=(w-text_w)/2:y=372`,
    );

    subLines.forEach((line, idx) => {
      const escaped = escapeDrawtext(line, 36);
      vfParts.push(
        `drawtext=fontfile='${fontEsc}':text='${escaped}':fontcolor=0xcbd5e1:fontsize=22:x=(w-text_w)/2:y=${454 + idx * 32}`,
      );
    });
  }

  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'smptehdbars=size=600x900:rate=1:duration=1',
    '-vf',
    vfParts.join(','),
    '-frames:v',
    '1',
    '-q:v',
    '3',
    '-f',
    'image2pipe',
    '-vcodec',
    'mjpeg',
    'pipe:1',
  ];
}

/**
 * Download the cleanest available 16:9 YouTube thumbnail (maxresdefault -> sddefault -> hqdefault).
 */
async function fetchYoutubeThumbnail(
  videoId: string,
  fallbackUrl?: string | null,
): Promise<{ buffer: Buffer; is4x3: boolean } | null> {
  const candidates: Array<{ url: string; is4x3: boolean }> = [
    { url: `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`, is4x3: false },
    { url: `https://i.ytimg.com/vi/${videoId}/sddefault.jpg`, is4x3: true },
    { url: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`, is4x3: true },
  ];
  if (fallbackUrl && !candidates.some((c) => c.url === fallbackUrl)) {
    candidates.push({ url: fallbackUrl, is4x3: fallbackUrl.includes('hqdefault') || fallbackUrl.includes('sddefault') });
  }

  for (const candidate of candidates) {
    try {
      const res = await fetch(candidate.url, {
        signal: AbortSignal.timeout(8000),
        headers: { 'User-Agent': 'FlowTube/1.0' },
      });
      if (!res.ok) continue;
      const arr = await res.arrayBuffer();
      if (arr.byteLength < 1024) continue;
      return { buffer: Buffer.from(arr), is4x3: candidate.is4x3 };
    } catch {
      // try next candidate
    }
  }
  return null;
}

const MAX_CACHED_ART_FILES = 2500;

export class PosterService {
  private readonly artDir: string;
  private readonly inFlight = new Map<string, Promise<Buffer | null>>();

  constructor(cacheDir: string) {
    this.artDir = path.join(cacheDir, 'art');
    fs.mkdirSync(this.artDir, { recursive: true });
  }

  private hashKey(raw: string): string {
    return crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16);
  }

  private pruneCacheIfNeeded(): void {
    try {
      const files = fs.readdirSync(this.artDir);
      if (files.length <= MAX_CACHED_ART_FILES) return;
      const stats = files
        .map((f) => {
          const full = path.join(this.artDir, f);
          try {
            return { full, mtimeMs: fs.statSync(full).mtimeMs };
          } catch {
            return null;
          }
        })
        .filter((x): x is { full: string; mtimeMs: number } => x !== null)
        .sort((a, b) => a.mtimeMs - b.mtimeMs);

      const toDelete = stats.slice(0, stats.length - Math.floor(MAX_CACHED_ART_FILES * 0.8));
      for (const item of toDelete) {
        try {
          fs.unlinkSync(item.full);
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore cache pruning errors
    }
  }

  private async runCached(
    cacheFile: string,
    generator: () => Promise<Buffer | null>,
  ): Promise<Buffer | null> {
    if (fs.existsSync(cacheFile)) {
      try {
        return fs.readFileSync(cacheFile);
      } catch {
        // regenerate below
      }
    }

    const existing = this.inFlight.get(cacheFile);
    if (existing) return existing;

    const promise = (async () => {
      try {
        const buf = await generator();
        if (buf && buf.byteLength > 0) {
          fs.writeFileSync(cacheFile, buf);
          this.pruneCacheIfNeeded();
        }
        return buf;
      } finally {
        this.inFlight.delete(cacheFile);
      }
    })();

    this.inFlight.set(cacheFile, promise);
    return promise;
  }

  async getChannelLogo(params: ChannelLogoParams): Promise<Buffer | null> {
    const key = this.hashKey(`logo:v1:${params.channelNumber}:${params.channelName}`);
    const cacheFile = path.join(this.artDir, `logo-${key}.png`);
    return this.runCached(cacheFile, async () => {
      try {
        const args = buildChannelLogoFfmpegArgs(params);
        const { stdout } = await execFileAsync('ffmpeg', args, {
          encoding: 'buffer',
          maxBuffer: 5 * 1024 * 1024,
          timeout: 15000,
        });
        return stdout.byteLength > 0 ? stdout : null;
      } catch {
        return null;
      }
    });
  }

  async getSlatePoster(params: SlatePosterParams): Promise<Buffer | null> {
    const key = this.hashKey(
      `slate:v1:${params.channelNumber}:${params.channelName}:${params.kind}:${params.subtitle ?? ''}`,
    );
    const cacheFile = path.join(this.artDir, `slate-${key}.jpg`);
    return this.runCached(cacheFile, async () => {
      try {
        const args = buildSlatePosterFfmpegArgs(params);
        const { stdout } = await execFileAsync('ffmpeg', args, {
          encoding: 'buffer',
          maxBuffer: 5 * 1024 * 1024,
          timeout: 15000,
        });
        return stdout.byteLength > 0 ? stdout : null;
      } catch {
        return null;
      }
    });
  }

  async getYoutubeShowPoster(params: {
    videoId: string;
    channelNumber: number;
    channelName: string;
    title: string;
    creatorName?: string;
    fallbackThumbUrl?: string | null;
  }): Promise<Buffer | null> {
    const key = this.hashKey(
      `yt:v2:${params.videoId}:${params.channelNumber}:${params.channelName}:${params.title}:${params.creatorName ?? ''}`,
    );
    const cacheFile = path.join(this.artDir, `poster-${key}.jpg`);

    return this.runCached(cacheFile, async () => {
      const thumb = await fetchYoutubeThumbnail(params.videoId, params.fallbackThumbUrl);
      if (!thumb) return null;

      const tmpInput = path.join(this.artDir, `tmp-${key}.jpg`);
      try {
        fs.writeFileSync(tmpInput, thumb.buffer);
        const args = buildShowPosterFfmpegArgs({
          inputImagePath: tmpInput,
          channelNumber: params.channelNumber,
          channelName: params.channelName,
          title: params.title,
          creatorName: params.creatorName,
          crop4x3To16x9: thumb.is4x3,
        });
        const { stdout } = await execFileAsync('ffmpeg', args, {
          encoding: 'buffer',
          maxBuffer: 5 * 1024 * 1024,
          timeout: 20000,
        });
        return stdout.byteLength > 0 ? stdout : null;
      } catch {
        // Graceful fallback: return raw thumbnail if ffmpeg fails
        return thumb.buffer;
      } finally {
        try {
          fs.unlinkSync(tmpInput);
        } catch {
          // ignore
        }
      }
    });
  }
}
