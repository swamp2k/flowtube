import fs from 'node:fs';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import type { ServerResponse } from 'node:http';
import type { DB, ScheduleSlotRow, TvChannelRow } from '../db/index.js';
import { getCurrentSlot } from './scheduler.js';
import { buildJellyfinStreamUrl } from './jellyfin.js';
import { resolvePlexStreamInfo, type PlexResolvedStream } from './plex.js';
import {
  buildSubtitleVfFilter,
  resolvePlexSubtitleFile,
  resolveYoutubeSubtitleFile,
} from './subtitles.js';
import { getSettings, type HwAccelMode, type StreamQuality } from './settings.js';
import { TsContinuityNormalizer } from './tsNormalizer.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_FONT_PATH = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf';

export type ActiveHwAccel = 'nvenc' | 'vaapi' | 'cpu';

export interface HwCapabilities {
  nvenc: boolean;
  vaapi: boolean;
  gpuName: string | null;
}

export interface ResolvedStreamSource {
  urls: string[];
  headers?: Record<string, string>;
}

export interface StreamerDeps {
  resolveYoutubeUrl?: (videoId: string, quality?: StreamQuality) => Promise<ResolvedStreamSource>;
  resolveYoutubeLiveUrl?: (target: string, quality?: StreamQuality) => Promise<ResolvedStreamSource>;
  resolvePlexUrl?: (ratingKey: string) => Promise<string | null>;
  gracePeriodMs?: number;
  urlCacheTtlMs?: number;
  hwCapabilities?: HwCapabilities;
  fontPath?: string | null;
  cacheDir?: string;
  logger?: { info: (msg: string) => void; warn: (msg: string) => void; error: (msg: string) => void };
}

export const DEFAULT_URL_CACHE_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours (YT signed URLs live ~5-6h)

interface CachedUrlEntry {
  urls: string[];
  expiresAt: number;
}

/**
 * In-memory TTL cache + in-flight deduplicator for resolved YouTube stream URLs.
 * Eliminates the ~2s cold `yt-dlp` lookup when zapping to a pre-warmed channel.
 */
export class YoutubeUrlCache {
  private readonly entries = new Map<string, CachedUrlEntry>();
  private readonly inFlight = new Map<string, Promise<string[]>>();

  constructor(private readonly ttlMs: number = DEFAULT_URL_CACHE_TTL_MS) {}

  private makeKey(kind: 'vod' | 'live', id: string, quality: StreamQuality): string {
    return `${kind}:${id}:${quality}`;
  }

  get(kind: 'vod' | 'live', id: string, quality: StreamQuality, nowMs: number = Date.now()): string[] | null {
    const key = this.makeKey(kind, id, quality);
    const hit = this.entries.get(key);
    if (!hit) return null;
    if (nowMs >= hit.expiresAt) {
      this.entries.delete(key);
      return null;
    }
    return hit.urls;
  }

  async getOrResolve(
    kind: 'vod' | 'live',
    id: string,
    quality: StreamQuality,
    resolver: () => Promise<ResolvedStreamSource>,
    nowMs: number = Date.now(),
  ): Promise<string[]> {
    const cached = this.get(kind, id, quality, nowMs);
    if (cached) return cached;

    const key = this.makeKey(kind, id, quality);
    const pending = this.inFlight.get(key);
    if (pending) return pending;

    const promise = (async () => {
      try {
        const resolved = await resolver();
        if (resolved.urls.length > 0) {
          // Live stream manifests expire faster (~25 min) than VOD signed URLs (~4h)
          const effectiveTtl = kind === 'live' ? Math.min(this.ttlMs, 20 * 60 * 1000) : this.ttlMs;
          this.entries.set(key, {
            urls: resolved.urls,
            expiresAt: Date.now() + effectiveTtl,
          });
        }
        return resolved.urls;
      } finally {
        this.inFlight.delete(key);
      }
    })();

    this.inFlight.set(key, promise);
    return promise;
  }

  invalidate(kind: 'vod' | 'live', id: string, quality?: StreamQuality): void {
    if (quality) {
      this.entries.delete(this.makeKey(kind, id, quality));
      return;
    }
    const prefix = `${kind}:${id}:`;
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) this.entries.delete(key);
    }
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
    this.inFlight.clear();
  }
}

/**
 * Safely escape text for ffmpeg's drawtext filter (`\`, `:`, `'`, `%`) and truncate.
 */
export function escapeDrawtext(text: string, maxLen = 64): string {
  const collapsed = text.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  const truncated = collapsed.length > maxLen ? `${collapsed.slice(0, maxLen - 1)}…` : collapsed;
  return truncated
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/%/g, '\\%');
}

/**
 * Resolve a usable TrueType font file for drawtext overlays, or null if absent.
 */
export function resolveFontPath(override?: string | null): string | null {
  if (override === null) return null;
  const candidate = override ?? DEFAULT_FONT_PATH;
  return fs.existsSync(candidate) ? candidate : null;
}

/**
 * Probe whether NVIDIA NVENC or VAAPI hardware encoding actually works in this container.
 */
export async function detectHardwareCapabilities(): Promise<HwCapabilities> {
  let nvenc = false;
  let vaapi = false;
  let gpuName: string | null = null;

  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      ['--query-gpu=name', '--format=csv,noheader'],
      { timeout: 3000 },
    );
    const name = stdout.trim().split(/\r?\n/)[0]?.trim();
    if (name) gpuName = name;
  } catch {
    // nvidia-smi not available
  }

  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=black:s=256x256:r=30:d=0.1',
        '-c:v',
        'h264_nvenc',
        '-f',
        'null',
        '-',
      ],
      { timeout: 8000 },
    );
    nvenc = true;
  } catch {
    nvenc = false;
  }

  if (fs.existsSync('/dev/dri/renderD128')) {
    try {
      await execFileAsync(
        'ffmpeg',
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-vaapi_device',
          '/dev/dri/renderD128',
          '-f',
          'lavfi',
          '-i',
          'color=c=black:s=256x256:r=30:d=0.1',
          '-vf',
          'format=nv12,hwupload',
          '-c:v',
          'h264_vaapi',
          '-f',
          'null',
          '-',
        ],
        { timeout: 8000 },
      );
      vaapi = true;
    } catch {
      vaapi = false;
    }
  }

  return { nvenc, vaapi, gpuName };
}

export function resolveEffectiveHwAccel(mode: HwAccelMode, caps: HwCapabilities): ActiveHwAccel {
  if (mode === 'cpu') return 'cpu';
  if (mode === 'nvenc') return caps.nvenc ? 'nvenc' : 'cpu';
  if (mode === 'vaapi') return caps.vaapi ? 'vaapi' : 'cpu';
  // auto
  if (caps.nvenc) return 'nvenc';
  if (caps.vaapi) return 'vaapi';
  return 'cpu';
}

export interface StreamQualitySpec {
  width: number;
  height: number;
  bitrate: string;
  maxrate: string;
  bufsize: string;
}

export function getStreamQualitySpec(quality: StreamQuality = '720p'): StreamQualitySpec {
  if (quality === '4k') {
    return { width: 3840, height: 2160, bitrate: '16000k', maxrate: '20000k', bufsize: '32000k' };
  }
  if (quality === '1440p') {
    return { width: 2560, height: 1440, bitrate: '10000k', maxrate: '12000k', bufsize: '20000k' };
  }
  if (quality === '1080p') {
    return { width: 1920, height: 1080, bitrate: '6000k', maxrate: '7000k', bufsize: '12000k' };
  }
  if (quality === '480p') {
    return { width: 854, height: 480, bitrate: '1500k', maxrate: '2000k', bufsize: '3500k' };
  }
  return { width: 1280, height: 720, bitrate: '3500k', maxrate: '4000k', bufsize: '7000k' };
}

export function buildYoutubeFormatSelector(quality: StreamQuality = '720p'): string {
  if (quality === '4k') {
    return 'bestvideo[height<=2160][vcodec!=av01]+bestaudio[ext=m4a]/bestvideo[height<=2160][vcodec!=av01]+bestaudio/bestvideo[height<=2160]+bestaudio/bestvideo[height<=1080][vcodec^=avc]+bestaudio[ext=m4a]/best';
  }
  if (quality === '1440p') {
    return 'bestvideo[height<=1440][vcodec!=av01]+bestaudio[ext=m4a]/bestvideo[height<=1440][vcodec!=av01]+bestaudio/bestvideo[height<=1440]+bestaudio/bestvideo[height<=1080][vcodec^=avc]+bestaudio[ext=m4a]/best';
  }
  if (quality === '1080p') {
    return 'best[height<=1080][ext=mp4]/bestvideo[height<=1080][vcodec^=avc]+bestaudio[ext=m4a]/bestvideo[height<=1080][vcodec!=av01]+bestaudio/best[height<=720][ext=mp4]/bestvideo[height<=720]+bestaudio/best';
  }
  if (quality === '480p') {
    return 'best[height<=480][ext=mp4]/bestvideo[height<=480][vcodec^=avc]+bestaudio[ext=m4a]/bestvideo[height<=480][vcodec!=av01]+bestaudio/best[height<=720][ext=mp4]/bestvideo[height<=720]+bestaudio/best';
  }
  return 'best[height<=720][ext=mp4]/bestvideo[height<=720][vcodec^=avc]+bestaudio[ext=m4a]/bestvideo[height<=720][vcodec!=av01]+bestaudio/best[height<=1080][ext=mp4]/bestvideo[height<=1080][vcodec^=avc]+bestaudio[ext=m4a]/bestvideo[height<=1080]+bestaudio/best';
}

/**
 * Resolve raw ad-free YouTube stream URL(s) on demand via yt-dlp (no personal cookies).
 * Matches the configured stream quality (default 720p) and prefers H.264/non-AV1 for GPU NVDEC.
 */
export async function defaultResolveYoutubeUrl(
  videoId: string,
  quality: StreamQuality = '720p',
): Promise<ResolvedStreamSource> {
  const { stdout } = await execFileAsync(
    'yt-dlp',
    [
      '--no-playlist',
      '--no-warnings',
      '-f',
      buildYoutubeFormatSelector(quality),
      '--get-url',
      `https://www.youtube.com/watch?v=${videoId}`,
    ],
    { timeout: 25000 },
  );

  const urls = stdout
    .split(/\r?\n/)
    .map((u) => u.trim())
    .filter((u) => u.startsWith('http'));

  if (urls.length === 0) {
    throw new Error(`yt-dlp returned no playable URLs for ${videoId}`);
  }
  return { urls };
}

/**
 * Resolve a 24/7 YouTube Live stream URL (accepts either a video ID or full YouTube URL).
 * Prefers combined HLS/live manifest at or below the configured resolution.
 */
export async function defaultResolveYoutubeLiveUrl(
  target: string,
  quality: StreamQuality = '720p',
): Promise<ResolvedStreamSource> {
  const spec = getStreamQualitySpec(quality);
  const inputUrl = /^https?:\/\//i.test(target)
    ? target
    : `https://www.youtube.com/watch?v=${target}`;

  const { stdout } = await execFileAsync(
    'yt-dlp',
    [
      '--no-playlist',
      '--no-warnings',
      '-f',
      `best[height<=${spec.height}]/best`,
      '--get-url',
      inputUrl,
    ],
    { timeout: 25000 },
  );

  const urls = stdout
    .split(/\r?\n/)
    .map((u) => u.trim())
    .filter((u) => u.startsWith('http'));

  if (urls.length === 0) {
    throw new Error(`yt-dlp returned no live stream URL for ${target}`);
  }
  return { urls: [urls[0]] };
}

function buildCombinedVf(baseParts: string[], hwAccel: ActiveHwAccel): string {
  const parts = [...baseParts];
  if (hwAccel === 'vaapi') {
    parts.push('format=nv12', 'hwupload');
  } else {
    parts.push('format=yuv420p');
  }
  return parts.join(',');
}

function buildCommonEncodeOutputArgs(params: {
  hwAccel: ActiveHwAccel;
  vfChain: string;
  audioFilter?: string;
  quality?: StreamQuality;
}): string[] {
  const { hwAccel, vfChain, audioFilter, quality = '720p' } = params;
  const spec = getStreamQualitySpec(quality);

  const videoEncoderArgs =
    hwAccel === 'nvenc'
      ? [
          '-vf',
          vfChain,
          '-r',
          '30',
          '-c:v',
          'h264_nvenc',
          '-profile:v',
          'main',
          '-preset',
          'p4',
          '-tune',
          'll',
          '-rc',
          'cbr',
          '-b:v',
          spec.bitrate,
          '-maxrate',
          spec.maxrate,
          '-bufsize',
          spec.bufsize,
          '-pix_fmt',
          'yuv420p',
          '-g',
          '30',
        ]
      : hwAccel === 'vaapi'
        ? [
            '-vf',
            vfChain,
            '-r',
            '30',
            '-c:v',
            'h264_vaapi',
            '-profile:v',
            'main',
            '-b:v',
            spec.bitrate,
            '-maxrate',
            spec.maxrate,
            '-bufsize',
            spec.bufsize,
            '-g',
            '30',
          ]
        : [
            '-vf',
            vfChain,
            '-r',
            '30',
            '-c:v',
            'libx264',
            '-profile:v',
            'main',
            '-preset',
            'veryfast',
            '-tune',
            'zerolatency',
            '-b:v',
            spec.bitrate,
            '-maxrate',
            spec.maxrate,
            '-bufsize',
            spec.bufsize,
            '-pix_fmt',
            'yuv420p',
            '-g',
            '30',
          ];

  const audioArgs = [
    ...(audioFilter ? ['-af', audioFilter] : []),
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-ar',
    '48000',
    '-ac',
    '2',
  ];

  return [
    ...videoEncoderArgs,
    ...audioArgs,
    '-f',
    'mpegts',
    '-mpegts_start_pid',
    '0x0100',
    '-mpegts_flags',
    '+resend_headers',
    '-muxpreload',
    '0',
    '-muxdelay',
    '0',
    'pipe:1',
  ];
}

/**
 * Build ffmpeg arguments for a 5-second retro cable station ident bumper
 * ("bumper-as-buffer") using the exact same 720p30 MPEG-TS broadcast spec.
 */
export function buildBumperFfmpegArgs(params: {
  channelNumber: number;
  channelName: string;
  nextTitle: string;
  durationSec?: number;
  hwAccel?: ActiveHwAccel;
  quality?: StreamQuality;
  fontPath?: string | null;
}): string[] {
  const {
    channelNumber,
    channelName,
    nextTitle,
    durationSec = 5,
    hwAccel = 'cpu',
    quality = '720p',
    fontPath,
  } = params;
  const spec = getStreamQualitySpec(quality);

  const resolvedFont = resolveFontPath(fontPath);
  const preInputArgs = hwAccel === 'vaapi' ? ['-vaapi_device', '/dev/dri/renderD128'] : [];

  const vfParts: string[] = [
    'setsar=1',
    // Subtle retro cable accent strip along the top edge
    'drawbox=x=0:y=0:w=iw:h=10:color=0x0ea5e9@0.9:t=fill',
  ];

  if (resolvedFont) {
    const escapedFont = escapeDrawtext(resolvedFont, 256);
    const header = escapeDrawtext(`CH ${channelNumber} · ${channelName}`, 48);
    const upNext = escapeDrawtext(`UP NEXT: ${nextTitle}`, 64);
    vfParts.push(
      `drawtext=fontfile='${escapedFont}':text='${header}':fontcolor=0x38bdf8:fontsize=42:x=(w-text_w)/2:y=(h-text_h)/2-36:box=1:boxcolor=black@0.45:boxborderw=14`,
      `drawtext=fontfile='${escapedFont}':text='${upNext}':fontcolor=white:fontsize=28:x=(w-text_w)/2:y=(h-text_h)/2+30:box=1:boxcolor=black@0.45:boxborderw=12`,
    );
  }

  const vfChain = buildCombinedVf(vfParts, hwAccel);
  const fadeOutStart = Math.max(0.5, Number((durationSec - 0.8).toFixed(2)));
  const chimeAudioFilter = `afade=t=in:d=0.4,afade=t=out:st=${fadeOutStart}:d=0.8`;

  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-fflags',
    '+genpts',
    ...preInputArgs,
    '-re',
    '-f',
    'lavfi',
    '-i',
    `color=c=0x0b1120:s=${spec.width}x${spec.height}:r=30:d=${durationSec}`,
    '-f',
    'lavfi',
    '-i',
    `aevalsrc=0.05*(sin(2*PI*220*t)+sin(2*PI*330*t)):s=48000:c=stereo:d=${durationSec}`,
    '-shortest',
    ...buildCommonEncodeOutputArgs({
      hwAccel,
      vfChain,
      audioFilter: chimeAudioFilter,
      quality,
    }),
  ];
}

/**
 * Build ffmpeg arguments for uniform 720p30 MPEG-TS output with fast pre-input seeking,
 * real-time loudness normalization on program streams, and SMPTE bars on off-air/maintenance slates.
 */
export function buildFfmpegArgs(params: {
  slot: ScheduleSlotRow | null;
  seekOffsetSec: number;
  remainingSec: number;
  sourceUrls: string[];
  hwAccel?: ActiveHwAccel;
  hwDecode?: boolean;
  quality?: StreamQuality;
  channelName?: string;
  fontPath?: string | null;
  preferredAudioIndex?: number;
  subtitlePath?: string | null;
}): string[] {
  const {
    slot,
    seekOffsetSec,
    remainingSec,
    sourceUrls,
    hwAccel = 'cpu',
    hwDecode = hwAccel === 'nvenc',
    quality = '720p',
    channelName,
    fontPath,
    preferredAudioIndex,
    subtitlePath,
  } = params;
  const spec = getStreamQualitySpec(quality);

  const preInputArgs = hwAccel === 'vaapi' ? ['-vaapi_device', '/dev/dri/renderD128'] : [];

  // Maintenance, Off-Air, or empty channel standby -> 90s SMPTE HD color bars + silent audio
  if (!slot || slot.item_type === 'maintenance' || sourceUrls.length === 0) {
    const slateDuration = Math.max(10, Math.min(remainingSec || 60, 3600));
    const resolvedFont = resolveFontPath(fontPath);
    const vfParts: string[] = ['setsar=1'];

    if (resolvedFont) {
      const escapedFont = escapeDrawtext(resolvedFont, 256);
      const primaryLabel =
        slot?.external_id === 'off_air'
          ? 'OFF AIR'
          : slot?.item_type === 'maintenance'
            ? 'DAILY MAINTENANCE'
            : 'STANDBY';
      const titleLine = escapeDrawtext(
        channelName ? `${channelName} — ${primaryLabel}` : primaryLabel,
        56,
      );
      const subLine = escapeDrawtext(
        slot?.description || slot?.title || 'Broadcasting resumes shortly',
        72,
      );
      vfParts.push(
        `drawtext=fontfile='${escapedFont}':text='${titleLine}':fontcolor=white:fontsize=38:x=(w-text_w)/2:y=(h-text_h)/2-28:box=1:boxcolor=black@0.75:boxborderw=22`,
        `drawtext=fontfile='${escapedFont}':text='${subLine}':fontcolor=0xe2e8f0:fontsize=24:x=(w-text_w)/2:y=(h-text_h)/2+34:box=1:boxcolor=black@0.75:boxborderw=14`,
      );
    }

    const vfChain = buildCombinedVf(vfParts, hwAccel);

    return [
      '-hide_banner',
      '-loglevel',
      'error',
      '-fflags',
      '+genpts',
      ...preInputArgs,
      '-re',
      '-f',
      'lavfi',
      '-i',
      `smptehdbars=size=${spec.width}x${spec.height}:rate=30:duration=${slateDuration}`,
      '-f',
      'lavfi',
      '-i',
      `anullsrc=r=48000:cl=stereo:d=${slateDuration}`,
      '-shortest',
      ...buildCommonEncodeOutputArgs({
        hwAccel,
        vfChain,
        quality,
      }),
    ];
  }

  // Real program stream (youtube, plex_movie, jellyfin_movie):
  // Uniform resolution@30fps SAR 1:1 + optional burned-in subtitles + single-pass dynaudnorm audio leveling
  const programVfParts = [
    `scale=${spec.width}:${spec.height}:force_original_aspect_ratio=decrease`,
    `pad=${spec.width}:${spec.height}:(ow-iw)/2:(oh-ih)/2`,
    'setsar=1',
    'fps=30',
  ];
  if (subtitlePath) {
    programVfParts.push(buildSubtitleVfFilter(subtitlePath, seekOffsetSec));
  }
  const programVfChain = buildCombinedVf(programVfParts, hwAccel);

  const args: string[] = ['-hide_banner', '-loglevel', 'error', '-fflags', '+genpts', ...preInputArgs, '-re'];
  const isLiveStream = slot.item_type === 'youtube_live';
  const seekStr = String(Math.max(0, Math.floor(seekOffsetSec)));
  const cudaDecodeArgs = hwAccel === 'nvenc' && hwDecode ? ['-hwaccel', 'cuda'] : [];
  const fastProbeArgs = ['-probesize', '500000', '-analyzeduration', '500000'];

  if (!isLiveStream && sourceUrls.length >= 2) {
    // Separate video + audio URLs from yt-dlp (apply CUDA NVDEC only to the video input)
    args.push(
      ...cudaDecodeArgs,
      ...fastProbeArgs,
      '-reconnect',
      '1',
      '-reconnect_streamed',
      '1',
      '-reconnect_delay_max',
      '5',
      '-ss',
      seekStr,
      '-i',
      sourceUrls[0],
      ...fastProbeArgs,
      '-reconnect',
      '1',
      '-reconnect_streamed',
      '1',
      '-reconnect_delay_max',
      '5',
      '-ss',
      seekStr,
      '-i',
      sourceUrls[1],
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
    );
  } else {
    args.push(
      ...cudaDecodeArgs,
      ...fastProbeArgs,
      '-reconnect',
      '1',
      '-reconnect_streamed',
      '1',
      '-reconnect_delay_max',
      '5',
      ...(isLiveStream ? [] : ['-ss', seekStr]),
      '-i',
      sourceUrls[0],
      ...(preferredAudioIndex !== undefined && preferredAudioIndex >= 0
        ? ['-map', '0:v:0', '-map', `0:a:${preferredAudioIndex}?`]
        : []),
    );
  }

  if (!isLiveStream && remainingSec > 0) {
    args.push('-t', String(Math.ceil(remainingSec + 2)));
  }

  args.push(
    ...buildCommonEncodeOutputArgs({
      hwAccel,
      vfChain: programVfChain,
      audioFilter: 'dynaudnorm=f=150:g=15',
      quality,
    }),
  );
  return args;
}

export const SURF_FLIP_THRESHOLD_SEC = 15;

export interface TuneEventContext {
  ytVideoId?: string | null;
  youtubeSourceId?: number | null;
}

/**
 * Look up the active YouTube video ID and source ID for a tune event, preferring
 * the session's active slot and falling back to the schedule at `at`.
 */
export function resolveSlotTuneContext(
  db: DB,
  channelId: number,
  activeSlot: ScheduleSlotRow | null,
  at: Date = new Date(),
): TuneEventContext {
  const slot = activeSlot ?? getCurrentSlot(db, channelId, at);
  if (!slot || slot.item_type !== 'youtube') {
    return { ytVideoId: null, youtubeSourceId: null };
  }
  try {
    const row = db
      .prepare('SELECT youtube_source_id FROM videos WHERE yt_video_id = ?')
      .get(slot.external_id) as { youtube_source_id: number } | undefined;
    return {
      ytVideoId: slot.external_id,
      youtubeSourceId: row?.youtube_source_id ?? null,
    };
  } catch {
    return { ytVideoId: slot.external_id, youtubeSourceId: null };
  }
}

/**
 * Record a viewer's lazy-tune session into `tune_events`.
 * Channel-surf flips under 15s are flagged with `is_surf_flip = 1` so watch-time stats aren't polluted.
 */
export function recordTuneEvent(
  db: DB,
  channelId: number,
  startedAt: Date,
  endedAt: Date = new Date(),
  context?: TuneEventContext,
): { durationSec: number; isSurfFlip: boolean } {
  const durationSec = Math.max(0, Math.round((endedAt.getTime() - startedAt.getTime()) / 1000));
  const isSurfFlip = durationSec < SURF_FLIP_THRESHOLD_SEC;
  try {
    db.prepare(
      `INSERT INTO tune_events (tv_channel_id, started_at, ended_at, duration_sec, is_surf_flip, yt_video_id, youtube_source_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      channelId,
      startedAt.toISOString(),
      endedAt.toISOString(),
      durationSec,
      isSurfFlip ? 1 : 0,
      context?.ytVideoId ?? null,
      context?.youtubeSourceId ?? null,
    );
  } catch {
    // Never break playback teardown if DB is closing
  }
  return { durationSec, isSurfFlip };
}

interface ResolvedSlotMedia {
  urls: string[];
  preferredAudioIndex?: number;
  subtitlePath?: string | null;
}

interface PrefetchedSlot {
  slotId: number;
  mediaPromise: Promise<ResolvedSlotMedia>;
}

class ChannelStreamSession {
  readonly channelId: number;
  private readonly db: DB;
  private readonly resolveYoutubeUrl: (videoId: string, quality?: StreamQuality) => Promise<ResolvedStreamSource>;
  private readonly resolveYoutubeLiveUrl: (target: string, quality?: StreamQuality) => Promise<ResolvedStreamSource>;
  private readonly resolvePlexStream: (ratingKey: string) => Promise<PlexResolvedStream | null>;
  private readonly urlCache: YoutubeUrlCache;
  private readonly getActiveHwAccel: () => ActiveHwAccel;
  private readonly gracePeriodMs: number;
  private readonly fontPath?: string | null;
  private readonly cacheDir: string;
  private readonly logger: NonNullable<StreamerDeps['logger']>;
  private readonly onEmpty: (channelId: number) => void;

  private viewers = new Map<ServerResponse, Date>();
  private ffmpeg: ChildProcess | null = null;
  private graceTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private starting = false;
  private lastSegmentWasBumper = false;
  private lastSegmentWasProgram = false;
  private prefetchedSlot: PrefetchedSlot | null = null;
  private currentSlot: ScheduleSlotRow | null = null;
  private tsNormalizer = new TsContinuityNormalizer();
  private consecutiveFailures = 0;
  private lastFailedSlotId: number | null = null;

  constructor(
    channelId: number,
    db: DB,
    deps: StreamerDeps,
    urlCache: YoutubeUrlCache,
    getActiveHwAccel: () => ActiveHwAccel,
    onEmpty: (channelId: number) => void,
  ) {
    this.channelId = channelId;
    this.db = db;
    this.resolveYoutubeUrl = deps.resolveYoutubeUrl ?? defaultResolveYoutubeUrl;
    this.resolveYoutubeLiveUrl = deps.resolveYoutubeLiveUrl ?? defaultResolveYoutubeLiveUrl;
    this.resolvePlexStream = deps.resolvePlexUrl
      ? async (key) => {
          const url = await deps.resolvePlexUrl!(key);
          return url ? { url } : null;
        }
      : (key) => resolvePlexStreamInfo(db, key);
    this.urlCache = urlCache;
    this.getActiveHwAccel = getActiveHwAccel;
    this.gracePeriodMs = deps.gracePeriodMs ?? 5000;
    this.fontPath = deps.fontPath;
    this.cacheDir = deps.cacheDir ?? process.env.CACHE_DIR ?? '/tmp/flowtube-cache';
    this.logger = deps.logger ?? {
      info: (m) => console.log(`[streamer] ${m}`),
      warn: (m) => console.warn(`[streamer] ${m}`),
      error: (m) => console.error(`[streamer] ${m}`),
    };
    this.onEmpty = onEmpty;
  }

  get viewerCount(): number {
    return this.viewers.size;
  }

  addViewer(res: ServerResponse): void {
    if (this.graceTimer) {
      clearTimeout(this.graceTimer);
      this.graceTimer = null;
    }

    const startedAt = new Date();
    this.viewers.set(res, startedAt);
    this.logger.info(`Channel ${this.channelId}: viewer connected (active=${this.viewers.size})`);

    const cleanup = () => {
      const joinedAt = this.viewers.get(res);
      if (!joinedAt) return;
      this.viewers.delete(res);
      const endedAt = new Date();
      const tuneContext = resolveSlotTuneContext(this.db, this.channelId, this.currentSlot, endedAt);
      const { durationSec, isSurfFlip } = recordTuneEvent(
        this.db,
        this.channelId,
        joinedAt,
        endedAt,
        tuneContext,
      );
      this.logger.info(
        `Channel ${this.channelId}: viewer disconnected after ${durationSec}s${isSurfFlip ? ' (surf flip)' : ''} (active=${this.viewers.size})`,
      );
      if (this.viewers.size === 0 && !this.stopped) {
        this.graceTimer = setTimeout(() => {
          if (this.viewers.size === 0) {
            this.stop();
            this.onEmpty(this.channelId);
          }
        }, this.gracePeriodMs);
      }
    };

    res.on('close', cleanup);
    res.on('error', cleanup);

    // Initial tune-in goes straight into the airing program (no bumper) for snappy surfing
    if (!this.ffmpeg && !this.starting && !this.stopped) {
      void this.playNextSegment();
    }
  }

  private getChannelMeta(): { channelNumber: number; channelName: string } {
    const ch = this.db
      .prepare('SELECT channel_number, name FROM tv_channels WHERE id = ?')
      .get(this.channelId) as Pick<TvChannelRow, 'channel_number' | 'name'> | undefined;
    return {
      channelNumber: ch?.channel_number ?? this.channelId,
      channelName: ch?.name ?? `Channel ${this.channelId}`,
    };
  }

  private getStreamQuality(): StreamQuality {
    return getSettings(this.db).yt_stream_quality;
  }

  private async resolveSlotMedia(slot: ScheduleSlotRow, quality: StreamQuality): Promise<ResolvedSlotMedia> {
    const settings = getSettings(this.db);
    const wantSubs = settings.subtitles_enabled;

    if (slot.item_type === 'youtube') {
      try {
        const [urls, subtitlePath] = await Promise.all([
          this.urlCache.getOrResolve('vod', slot.external_id, quality, () =>
            this.resolveYoutubeUrl(slot.external_id, quality),
          ),
          wantSubs
            ? resolveYoutubeSubtitleFile({
                cacheDir: this.cacheDir,
                videoId: slot.external_id,
                langPref: settings.subtitles_language,
                mode: settings.subtitles_youtube_mode,
              }).catch(() => null)
            : Promise.resolve(null),
        ]);
        this.db
          .prepare('UPDATE videos SET last_aired_at = CURRENT_TIMESTAMP WHERE yt_video_id = ?')
          .run(slot.external_id);
        return { urls, subtitlePath };
      } catch (err) {
        this.logger.warn(
          `Channel ${this.channelId}: failed to resolve YouTube ${slot.external_id}: ${err instanceof Error ? err.message : String(err)}`,
        );
        return { urls: [] };
      }
    }
    if (slot.item_type === 'youtube_live') {
      try {
        const urls = await this.urlCache.getOrResolve('live', slot.external_id, quality, () =>
          this.resolveYoutubeLiveUrl(slot.external_id, quality),
        );
        return { urls };
      } catch (err) {
        this.logger.warn(
          `Channel ${this.channelId}: failed to resolve YouTube Live ${slot.external_id}: ${err instanceof Error ? err.message : String(err)}`,
        );
        return { urls: [] };
      }
    }
    if (slot.item_type === 'jellyfin_movie') {
      const jfUrl = buildJellyfinStreamUrl(this.db, slot.external_id);
      if (!jfUrl) {
        this.logger.warn(`Channel ${this.channelId}: Jellyfin URL/API key missing for ${slot.external_id}`);
        return { urls: [] };
      }
      return { urls: [jfUrl] };
    }
    if (slot.item_type === 'plex_movie') {
      const plex = await this.resolvePlexStream(slot.external_id);
      if (!plex?.url) {
        this.logger.warn(`Channel ${this.channelId}: Plex stream resolution failed for ${slot.external_id}`);
        return { urls: [] };
      }
      let subtitlePath: string | null = null;
      if (wantSubs && plex.streams && plex.plexBaseUrl && plex.plexToken) {
        subtitlePath = await resolvePlexSubtitleFile({
          cacheDir: this.cacheDir,
          ratingKey: slot.external_id,
          mediaUrl: plex.url,
          plexBaseUrl: plex.plexBaseUrl,
          plexToken: plex.plexToken,
          streams: plex.streams,
          langPref: settings.subtitles_language,
        }).catch(() => null);
      }
      return { urls: [plex.url], preferredAudioIndex: plex.audioStreamIndex, subtitlePath };
    }
    return { urls: [] };
  }

  private spawnSegmentProcess(params: {
    args: string[];
    hwAccel: ActiveHwAccel;
    isBumper: boolean;
    isProgram: boolean;
    onQuickHwFailure: () => void;
    onComplete: (code: number | null, signal: NodeJS.Signals | null, ranMs: number) => void;
  }): void {
    const { args, hwAccel, isBumper, isProgram, onQuickHwFailure, onComplete } = params;
    const startedAt = Date.now();
    this.lastSegmentWasBumper = isBumper;
    this.lastSegmentWasProgram = isProgram;
    this.tsNormalizer.beginSegment();

    const child = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    this.ffmpeg = child;
    this.starting = false;

    child.stdout.on('data', (chunk: Buffer) => {
      const normalized = this.tsNormalizer.push(chunk);
      if (normalized.length === 0) return;
      for (const viewer of this.viewers.keys()) {
        if (!viewer.writableEnded && !viewer.destroyed) {
          viewer.write(normalized);
        }
      }
    });

    child.stderr.on('data', (data: Buffer) => {
      const msg = data.toString().trim();
      if (msg) {
        const snippet = msg.length > 320 ? `…${msg.slice(-320)}` : msg;
        this.logger.warn(`ffmpeg[ch${this.channelId}]: ${snippet}`);
      }
    });

    child.on('exit', (code, signal) => {
      if (this.ffmpeg === child) {
        this.ffmpeg = null;
      }
      if (this.stopped || this.viewers.size === 0) return;

      const ranMs = Date.now() - startedAt;
      const quickHwFailure = code !== 0 && hwAccel !== 'cpu' && ranMs < 5000;
      if (quickHwFailure) {
        this.logger.warn(
          `Channel ${this.channelId}: ${hwAccel} exited quickly (code=${code}); retrying segment on CPU`,
        );
        setTimeout(() => {
          if (!this.stopped && this.viewers.size > 0 && !this.ffmpeg && !this.starting) {
            onQuickHwFailure();
          }
        }, 250);
        return;
      }

      onComplete(code, signal, ranMs);
    });

    child.on('error', (err) => {
      this.logger.error(`Channel ${this.channelId}: ffmpeg spawn error: ${err.message}`);
      if (this.ffmpeg === child) this.ffmpeg = null;
    });
  }

  private playBumperSegment(upcomingSlot: ScheduleSlotRow, forceCpuFallback = false): void {
    if (this.stopped || this.viewers.size === 0) return;
    this.starting = true;

    const { channelNumber, channelName } = this.getChannelMeta();
    const hwAccel: ActiveHwAccel = forceCpuFallback ? 'cpu' : this.getActiveHwAccel();
    const quality = this.getStreamQuality();

    // Start pre-resolving the upcoming slot's URL in parallel while the 5s ident plays
    if (!forceCpuFallback) {
      this.prefetchedSlot = {
        slotId: upcomingSlot.id,
        mediaPromise: this.resolveSlotMedia(upcomingSlot, quality),
      };
    }

    const args = buildBumperFfmpegArgs({
      channelNumber,
      channelName,
      nextTitle: upcomingSlot.title,
      durationSec: 5,
      hwAccel,
      quality,
      fontPath: this.fontPath,
    });

    this.logger.info(
      `Channel ${this.channelId}: playing 5s ident bumper ("UP NEXT: ${upcomingSlot.title}") hw=${hwAccel} quality=${quality}`,
    );

    this.spawnSegmentProcess({
      args,
      hwAccel,
      isBumper: true,
      isProgram: false,
      onQuickHwFailure: () => this.playBumperSegment(upcomingSlot, true),
      onComplete: () => {
        if (!this.stopped && this.viewers.size > 0 && !this.ffmpeg && !this.starting) {
          void this.playNextSegment();
        }
      },
    });
  }

  private async playNextSegment(fallbackStage: 0 | 1 | 2 = 0): Promise<void> {
    if (this.stopped || this.viewers.size === 0) return;
    this.starting = true;

    try {
      const now = new Date();
      const slot = getCurrentSlot(this.db, this.channelId, now);
      this.currentSlot = slot;
      const { channelName } = this.getChannelMeta();
      const quality = this.getStreamQuality();

      let seekOffsetSec = 0;
      let remainingSec = 60;
      let sourceUrls: string[] = [];
      let preferredAudioIndex: number | undefined;
      let subtitlePath: string | null = null;

      const prefetched = this.prefetchedSlot;
      this.prefetchedSlot = null;

      if (slot) {
        if (this.lastFailedSlotId !== slot.id) {
          this.consecutiveFailures = 0;
          this.lastFailedSlotId = null;
        }
        const startMs = new Date(slot.start_time).getTime();
        const endMs = new Date(slot.end_time).getTime();
        seekOffsetSec = Math.max(0, Math.floor((now.getTime() - startMs) / 1000));
        remainingSec = Math.max(5, Math.ceil((endMs - now.getTime()) / 1000));

        // If the same slot just failed repeatedly (even after URL cache invalidation),
        // briefly air a 15s standby slate so viewers receive a valid MPEG-TS signal instead of stalling.
        const useTemporarySlate = this.consecutiveFailures >= 2 && this.lastFailedSlotId === slot.id;
        if (useTemporarySlate) {
          this.logger.warn(
            `Channel ${this.channelId}: slot "${slot.title}" failed ${this.consecutiveFailures}x; airing 15s standby slate before retry`,
          );
          this.consecutiveFailures = 0;
          sourceUrls = [];
          remainingSec = Math.min(remainingSec, 15);
        } else if (slot.item_type !== 'maintenance') {
          const resolved =
            prefetched && prefetched.slotId === slot.id
              ? await prefetched.mediaPromise
              : await this.resolveSlotMedia(slot, quality);
          sourceUrls = resolved.urls;
          preferredAudioIndex = resolved.preferredAudioIndex;
          subtitlePath = resolved.subtitlePath ?? null;
          if (sourceUrls.length === 0) {
            remainingSec = 15;
          }
        }
      }

      if (this.stopped || this.viewers.size === 0) {
        this.starting = false;
        return;
      }

      // Recalculate seekOffset/remainingSec against fresh wall-clock after async URL resolution
      if (slot && sourceUrls.length > 0) {
        const freshNow = Date.now();
        const startMs = new Date(slot.start_time).getTime();
        const endMs = new Date(slot.end_time).getTime();
        seekOffsetSec = Math.max(0, Math.floor((freshNow - startMs) / 1000));
        remainingSec = Math.max(5, Math.ceil((endMs - freshNow) / 1000));
      }

      // Two-stage fallback: stage 0 = configured HW + NVDEC, stage 1 = NVENC w/ software decode, stage 2 = CPU
      const configuredHw = this.getActiveHwAccel();
      const hwAccel: ActiveHwAccel = fallbackStage >= 2 ? 'cpu' : configuredHw;
      const hwDecode = hwAccel === 'nvenc' && fallbackStage === 0;
      const nextFallbackStage: 1 | 2 = hwAccel === 'nvenc' && fallbackStage === 0 ? 1 : 2;
      const isProgram = Boolean(slot && slot.item_type !== 'maintenance' && sourceUrls.length > 0);
      const args = buildFfmpegArgs({
        slot,
        seekOffsetSec,
        remainingSec,
        sourceUrls,
        hwAccel,
        hwDecode,
        quality,
        channelName,
        fontPath: this.fontPath,
        preferredAudioIndex,
        subtitlePath,
      });

      this.logger.info(
        `Channel ${this.channelId}: starting segment "${slot?.title ?? 'Standby Slate'}" hw=${hwAccel}${hwDecode ? '+cuda_dec' : ''} quality=${quality} seek=${seekOffsetSec}s rem=${remainingSec}s${subtitlePath ? ' subs=on' : ''}`,
      );

      this.spawnSegmentProcess({
        args,
        hwAccel,
        isBumper: false,
        isProgram,
        onQuickHwFailure: () => void this.playNextSegment(nextFallbackStage),
        onComplete: (code, signal, ranMs) => {
          if (code === 0 || ranMs >= 10_000) {
            this.consecutiveFailures = 0;
            this.lastFailedSlotId = null;
          } else if (slot && isProgram) {
            this.lastFailedSlotId = slot.id;
            this.consecutiveFailures += 1;
            // Invalidate cached YouTube URL on quick CPU failure (e.g. HTTP 403/expired signed URL)
            if (slot.item_type === 'youtube' || slot.item_type === 'youtube_live') {
              const kind = slot.item_type === 'youtube_live' ? 'live' : 'vod';
              this.urlCache.invalidate(kind, slot.external_id, quality);
              this.logger.warn(
                `Channel ${this.channelId}: invalidated cached ${kind} URL for ${slot.external_id} after quick failure (code=${code})`,
              );
            }
          }

          // Insert a 5-second station ident bumper between consecutive real VOD program segments
          if (
            code === 0 &&
            this.lastSegmentWasProgram &&
            !this.lastSegmentWasBumper &&
            slot?.item_type !== 'youtube_live'
          ) {
            const lookahead = new Date(Date.now() + 5000);
            const upcoming = getCurrentSlot(this.db, this.channelId, lookahead);
            if (upcoming && upcoming.item_type !== 'maintenance' && upcoming.item_type !== 'youtube_live') {
              this.playBumperSegment(upcoming);
              return;
            }
          }

          const delay = code === 0 ? 150 : 2000;
          this.logger.info(
            `Channel ${this.channelId}: segment ended (code=${code}, signal=${signal}); advancing in ${delay}ms`,
          );
          setTimeout(() => {
            if (!this.stopped && this.viewers.size > 0 && !this.ffmpeg && !this.starting) {
              void this.playNextSegment();
            }
          }, delay);
        },
      });
    } catch (err) {
      this.starting = false;
      this.logger.error(
        `Channel ${this.channelId}: segment error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Restart the active ffmpeg segment in place (keeping connected viewers alive) so
   * live settings changes such as global subtitles take effect immediately.
   */
  restartCurrentSegment(): void {
    if (this.stopped || this.viewers.size === 0) return;
    this.prefetchedSlot = null;
    if (this.ffmpeg) {
      const old = this.ffmpeg;
      this.ffmpeg = null;
      try {
        old.removeAllListeners('exit');
        old.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    this.starting = false;
    void this.playNextSegment();
  }

  stop(): void {
    this.stopped = true;
    this.prefetchedSlot = null;
    if (this.graceTimer) {
      clearTimeout(this.graceTimer);
      this.graceTimer = null;
    }
    if (this.ffmpeg) {
      try {
        this.ffmpeg.kill('SIGTERM');
      } catch {
        // ignore
      }
      this.ffmpeg = null;
    }
    const endedAt = new Date();
    const tuneContext = resolveSlotTuneContext(this.db, this.channelId, this.currentSlot, endedAt);
    const active = [...this.viewers.entries()];
    this.viewers.clear();
    for (const [viewer, joinedAt] of active) {
      recordTuneEvent(this.db, this.channelId, joinedAt, endedAt, tuneContext);
      if (!viewer.writableEnded) {
        try {
          viewer.end();
        } catch {
          // ignore
        }
      }
    }
  }
}

export class StreamManager {
  private sessions = new Map<number, ChannelStreamSession>();
  private hwCaps: HwCapabilities;
  readonly urlCache: YoutubeUrlCache;
  private prewarmTimer: NodeJS.Timeout | null = null;
  private prewarmRunning = false;

  constructor(
    private readonly db: DB,
    private readonly deps: StreamerDeps = {},
  ) {
    this.hwCaps = deps.hwCapabilities ?? { nvenc: false, vaapi: false, gpuName: null };
    this.urlCache = new YoutubeUrlCache(deps.urlCacheTtlMs);
  }

  async initHardware(): Promise<HwCapabilities> {
    if (!this.deps.hwCapabilities) {
      this.hwCaps = await detectHardwareCapabilities();
    }
    return this.hwCaps;
  }

  getHardwareInfo(): { capabilities: HwCapabilities; active: ActiveHwAccel; configured: HwAccelMode } {
    const configured = getSettings(this.db).hw_accel;
    return {
      capabilities: this.hwCaps,
      configured,
      active: resolveEffectiveHwAccel(configured, this.hwCaps),
    };
  }

  attachViewer(channelId: number, res: ServerResponse): void {
    let session = this.sessions.get(channelId);
    if (!session) {
      session = new ChannelStreamSession(
        channelId,
        this.db,
        this.deps,
        this.urlCache,
        () => this.getHardwareInfo().active,
        (id) => {
          this.sessions.delete(id);
        },
      );
      this.sessions.set(channelId, session);
    }
    session.addViewer(res);
    // Warm adjacent channels (Ch-1 / Ch+1) in the background for snappy surfing
    void this.prewarmAdjacentChannels(channelId);
  }

  /**
   * Pre-resolve the currently airing YouTube/YouTube-Live slot for a single channel into `urlCache`.
   */
  async prewarmChannel(channelId: number, now: Date = new Date()): Promise<boolean> {
    const slot = getCurrentSlot(this.db, channelId, now);
    if (!slot || (slot.item_type !== 'youtube' && slot.item_type !== 'youtube_live')) {
      return false;
    }
    const quality = getSettings(this.db).yt_stream_quality;
    const kind = slot.item_type === 'youtube_live' ? 'live' : 'vod';
    if (this.urlCache.get(kind, slot.external_id, quality, now.getTime())) {
      return true;
    }
    const resolver =
      kind === 'live'
        ? this.deps.resolveYoutubeLiveUrl ?? defaultResolveYoutubeLiveUrl
        : this.deps.resolveYoutubeUrl ?? defaultResolveYoutubeUrl;
    try {
      const urls = await this.urlCache.getOrResolve(kind, slot.external_id, quality, () =>
        resolver(slot.external_id, quality),
      );
      return urls.length > 0;
    } catch {
      return false;
    }
  }

  /**
   * Pre-warm Ch-1 and Ch+1 (in channel_number order, wrapping around) around `channelId`.
   */
  async prewarmAdjacentChannels(channelId: number, now: Date = new Date()): Promise<number[]> {
    const channels = this.db
      .prepare('SELECT id FROM tv_channels WHERE enabled = 1 ORDER BY channel_number ASC')
      .all() as Array<{ id: number }>;
    if (channels.length <= 1) return [];
    const idx = channels.findIndex((c) => c.id === channelId);
    if (idx === -1) return [];

    const prevId = channels[(idx - 1 + channels.length) % channels.length].id;
    const nextId = channels[(idx + 1) % channels.length].id;
    const targets = [...new Set([prevId, nextId].filter((id) => id !== channelId))];
    await Promise.all(targets.map((id) => this.prewarmChannel(id, now)));
    return targets;
  }

  /**
   * Gently pre-warm the currently airing YouTube slot for all enabled channels
   * (capped concurrency = 2) so cold channel zaps hit a warm URL cache.
   */
  async prewarmAllActiveSlots(options: { concurrency?: number; spacingMs?: number; now?: Date } = {}): Promise<number> {
    if (this.prewarmRunning) return 0;
    this.prewarmRunning = true;
    const concurrency = Math.max(1, options.concurrency ?? 2);
    const spacingMs = Math.max(0, options.spacingMs ?? 250);
    const now = options.now ?? new Date();
    let warmed = 0;

    try {
      const channels = this.db
        .prepare('SELECT id FROM tv_channels WHERE enabled = 1 ORDER BY channel_number ASC')
        .all() as Array<{ id: number }>;

      let cursor = 0;
      const worker = async () => {
        while (cursor < channels.length) {
          const ch = channels[cursor++];
          const ok = await this.prewarmChannel(ch.id, now);
          if (ok) warmed++;
          if (spacingMs > 0 && cursor < channels.length) {
            await new Promise((r) => setTimeout(r, spacingMs));
          }
        }
      };

      await Promise.all(Array.from({ length: Math.min(concurrency, channels.length) }, () => worker()));
      return warmed;
    } finally {
      this.prewarmRunning = false;
    }
  }

  startBackgroundPrewarmer(intervalMs = 90_000): void {
    this.stopBackgroundPrewarmer();
    // Initial gentle warm 5s after startup
    const initialTimer = setTimeout(() => {
      void this.prewarmAllActiveSlots({ concurrency: 2, spacingMs: 400 });
    }, 5_000);
    initialTimer.unref?.();

    this.prewarmTimer = setInterval(() => {
      void this.prewarmAllActiveSlots({ concurrency: 2, spacingMs: 400 });
    }, Math.max(30_000, intervalMs));
    this.prewarmTimer.unref?.();
  }

  stopBackgroundPrewarmer(): void {
    if (this.prewarmTimer) {
      clearInterval(this.prewarmTimer);
      this.prewarmTimer = null;
    }
  }

  getViewerCount(channelId: number): number {
    return this.sessions.get(channelId)?.viewerCount ?? 0;
  }

  restartActiveSessions(): void {
    for (const session of this.sessions.values()) {
      session.restartCurrentSegment();
    }
  }

  getTotalViewers(): number {
    let total = 0;
    for (const s of this.sessions.values()) {
      total += s.viewerCount;
    }
    return total;
  }

  stopAll(): void {
    this.stopBackgroundPrewarmer();
    for (const session of this.sessions.values()) {
      session.stop();
    }
    this.sessions.clear();
  }
}
