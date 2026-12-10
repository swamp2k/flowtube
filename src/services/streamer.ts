import fs from 'node:fs';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import type { ServerResponse } from 'node:http';
import type { DB, ScheduleSlotRow } from '../db/index.js';
import { getCurrentSlot } from './scheduler.js';
import { buildJellyfinStreamUrl } from './jellyfin.js';
import { resolvePlexStreamUrl } from './plex.js';
import { getSettings, type HwAccelMode } from './settings.js';

const execFileAsync = promisify(execFile);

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
  resolveYoutubeUrl?: (videoId: string) => Promise<ResolvedStreamSource>;
  resolvePlexUrl?: (ratingKey: string) => Promise<string | null>;
  gracePeriodMs?: number;
  hwCapabilities?: HwCapabilities;
  logger?: { info: (msg: string) => void; warn: (msg: string) => void; error: (msg: string) => void };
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

/**
 * Resolve raw ad-free YouTube stream URL(s) on demand via yt-dlp (no personal cookies).
 */
export async function defaultResolveYoutubeUrl(videoId: string): Promise<ResolvedStreamSource> {
  const { stdout } = await execFileAsync(
    'yt-dlp',
    [
      '--no-playlist',
      '--no-warnings',
      '-f',
      'best[height<=1080][ext=mp4]/bestvideo[height<=1080][vcodec^=avc]+bestaudio[ext=m4a]/bestvideo[height<=1080]+bestaudio/best',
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
 * Build ffmpeg arguments for MPEG-TS output with fast pre-input seeking and HW acceleration.
 */
export function buildFfmpegArgs(params: {
  slot: ScheduleSlotRow | null;
  seekOffsetSec: number;
  remainingSec: number;
  sourceUrls: string[];
  hwAccel?: ActiveHwAccel;
}): string[] {
  const { slot, seekOffsetSec, remainingSec, sourceUrls, hwAccel = 'cpu' } = params;

  const videoEncoderArgs =
    hwAccel === 'nvenc'
      ? [
          '-c:v',
          'h264_nvenc',
          '-preset',
          'p4',
          '-tune',
          'll',
          '-rc',
          'cbr',
          '-b:v',
          '3500k',
          '-maxrate',
          '4000k',
          '-bufsize',
          '7000k',
          '-pix_fmt',
          'yuv420p',
          '-g',
          '60',
        ]
      : hwAccel === 'vaapi'
        ? [
            '-vf',
            'format=nv12,hwupload',
            '-c:v',
            'h264_vaapi',
            '-b:v',
            '3500k',
            '-maxrate',
            '4000k',
            '-bufsize',
            '7000k',
            '-g',
            '60',
          ]
        : [
            '-c:v',
            'libx264',
            '-preset',
            'veryfast',
            '-tune',
            'zerolatency',
            '-b:v',
            '3500k',
            '-maxrate',
            '4000k',
            '-bufsize',
            '7000k',
            '-pix_fmt',
            'yuv420p',
            '-g',
            '60',
          ];

  const commonOut = [
    ...videoEncoderArgs,
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-ar',
    '48000',
    '-ac',
    '2',
    '-f',
    'mpegts',
    '-mpegts_flags',
    '+resend_headers',
    '-muxdelay',
    '0',
    'pipe:1',
  ];

  const preInputArgs = hwAccel === 'vaapi' ? ['-vaapi_device', '/dev/dri/renderD128'] : [];

  // Maintenance or empty channel slate
  if (!slot || slot.item_type === 'maintenance' || sourceUrls.length === 0) {
    const slateDuration = Math.max(10, Math.min(remainingSec || 60, 3600));
    return [
      '-hide_banner',
      '-loglevel',
      'error',
      ...preInputArgs,
      '-re',
      '-f',
      'lavfi',
      '-i',
      `color=c=0x0f172a:s=1280x720:r=30:d=${slateDuration}`,
      '-f',
      'lavfi',
      '-i',
      `anullsrc=r=48000:cl=stereo:d=${slateDuration}`,
      '-shortest',
      ...commonOut,
    ];
  }

  const args: string[] = ['-hide_banner', '-loglevel', 'error', ...preInputArgs, '-re'];
  const seekStr = String(Math.max(0, Math.floor(seekOffsetSec)));

  if (sourceUrls.length >= 2) {
    // Separate video + audio URLs from yt-dlp
    args.push(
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
    );
  }

  if (remainingSec > 0) {
    args.push('-t', String(Math.ceil(remainingSec + 2)));
  }

  args.push(...commonOut);
  return args;
}

export const SURF_FLIP_THRESHOLD_SEC = 15;

/**
 * Record a viewer's lazy-tune session into `tune_events`.
 * Channel-surf flips under 15s are flagged with `is_surf_flip = 1` so watch-time stats aren't polluted.
 */
export function recordTuneEvent(
  db: DB,
  channelId: number,
  startedAt: Date,
  endedAt: Date = new Date(),
): { durationSec: number; isSurfFlip: boolean } {
  const durationSec = Math.max(0, Math.round((endedAt.getTime() - startedAt.getTime()) / 1000));
  const isSurfFlip = durationSec < SURF_FLIP_THRESHOLD_SEC;
  try {
    db.prepare(
      `INSERT INTO tune_events (tv_channel_id, started_at, ended_at, duration_sec, is_surf_flip)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(channelId, startedAt.toISOString(), endedAt.toISOString(), durationSec, isSurfFlip ? 1 : 0);
  } catch {
    // Never break playback teardown if DB is closing
  }
  return { durationSec, isSurfFlip };
}

class ChannelStreamSession {
  readonly channelId: number;
  private readonly db: DB;
  private readonly resolveYoutubeUrl: (videoId: string) => Promise<ResolvedStreamSource>;
  private readonly resolvePlexUrl: (ratingKey: string) => Promise<string | null>;
  private readonly getActiveHwAccel: () => ActiveHwAccel;
  private readonly gracePeriodMs: number;
  private readonly logger: NonNullable<StreamerDeps['logger']>;
  private readonly onEmpty: (channelId: number) => void;

  private viewers = new Map<ServerResponse, Date>();
  private ffmpeg: ChildProcess | null = null;
  private graceTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private starting = false;

  constructor(
    channelId: number,
    db: DB,
    deps: StreamerDeps,
    getActiveHwAccel: () => ActiveHwAccel,
    onEmpty: (channelId: number) => void,
  ) {
    this.channelId = channelId;
    this.db = db;
    this.resolveYoutubeUrl = deps.resolveYoutubeUrl ?? defaultResolveYoutubeUrl;
    this.resolvePlexUrl = deps.resolvePlexUrl ?? ((key) => resolvePlexStreamUrl(db, key));
    this.getActiveHwAccel = getActiveHwAccel;
    this.gracePeriodMs = deps.gracePeriodMs ?? 5000;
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
      const { durationSec, isSurfFlip } = recordTuneEvent(this.db, this.channelId, joinedAt, new Date());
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

    if (!this.ffmpeg && !this.starting && !this.stopped) {
      void this.playNextSegment();
    }
  }

  private async playNextSegment(forceCpuFallback = false): Promise<void> {
    if (this.stopped || this.viewers.size === 0) return;
    this.starting = true;

    try {
      const now = new Date();
      const slot = getCurrentSlot(this.db, this.channelId, now);

      let seekOffsetSec = 0;
      let remainingSec = 60;
      let sourceUrls: string[] = [];

      if (slot) {
        const startMs = new Date(slot.start_time).getTime();
        const endMs = new Date(slot.end_time).getTime();
        seekOffsetSec = Math.max(0, Math.floor((now.getTime() - startMs) / 1000));
        remainingSec = Math.max(5, Math.ceil((endMs - now.getTime()) / 1000));

        if (slot.item_type === 'youtube') {
          try {
            const resolved = await this.resolveYoutubeUrl(slot.external_id);
            sourceUrls = resolved.urls;
            this.db
              .prepare('UPDATE videos SET last_aired_at = CURRENT_TIMESTAMP WHERE yt_video_id = ?')
              .run(slot.external_id);
          } catch (err) {
            this.logger.warn(
              `Channel ${this.channelId}: failed to resolve YouTube ${slot.external_id}: ${err instanceof Error ? err.message : String(err)}`,
            );
            remainingSec = 15;
          }
        } else if (slot.item_type === 'jellyfin_movie') {
          const jfUrl = buildJellyfinStreamUrl(this.db, slot.external_id);
          if (jfUrl) {
            sourceUrls = [jfUrl];
          } else {
            this.logger.warn(`Channel ${this.channelId}: Jellyfin URL/API key missing for ${slot.external_id}`);
            remainingSec = 15;
          }
        } else if (slot.item_type === 'plex_movie') {
          const plexUrl = await this.resolvePlexUrl(slot.external_id);
          if (plexUrl) {
            sourceUrls = [plexUrl];
          } else {
            this.logger.warn(`Channel ${this.channelId}: Plex stream resolution failed for ${slot.external_id}`);
            remainingSec = 15;
          }
        }
      }

      if (this.stopped || this.viewers.size === 0) {
        this.starting = false;
        return;
      }

      const hwAccel: ActiveHwAccel = forceCpuFallback ? 'cpu' : this.getActiveHwAccel();
      const args = buildFfmpegArgs({ slot, seekOffsetSec, remainingSec, sourceUrls, hwAccel });
      const startedAt = Date.now();
      this.logger.info(
        `Channel ${this.channelId}: starting segment "${slot?.title ?? 'Standby Slate'}" hw=${hwAccel} seek=${seekOffsetSec}s rem=${remainingSec}s`,
      );

      const child = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
      this.ffmpeg = child;
      this.starting = false;

      child.stdout.on('data', (chunk: Buffer) => {
        for (const viewer of this.viewers.keys()) {
          if (!viewer.writableEnded && !viewer.destroyed) {
            viewer.write(chunk);
          }
        }
      });

      child.stderr.on('data', (data: Buffer) => {
        const msg = data.toString().trim();
        if (msg) this.logger.warn(`ffmpeg[ch${this.channelId}]: ${msg.slice(0, 300)}`);
      });

      child.on('exit', (code, signal) => {
        if (this.ffmpeg === child) {
          this.ffmpeg = null;
        }
        if (!this.stopped && this.viewers.size > 0) {
          const ranMs = Date.now() - startedAt;
          const quickHwFailure = code !== 0 && hwAccel !== 'cpu' && ranMs < 5000;
          if (quickHwFailure) {
            this.logger.warn(
              `Channel ${this.channelId}: ${hwAccel} exited quickly (code=${code}); retrying segment on CPU`,
            );
            setTimeout(() => {
              if (!this.stopped && this.viewers.size > 0 && !this.ffmpeg && !this.starting) {
                void this.playNextSegment(true);
              }
            }, 250);
            return;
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
        }
      });

      child.on('error', (err) => {
        this.logger.error(`Channel ${this.channelId}: ffmpeg spawn error: ${err.message}`);
        if (this.ffmpeg === child) this.ffmpeg = null;
      });
    } catch (err) {
      this.starting = false;
      this.logger.error(
        `Channel ${this.channelId}: segment error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  stop(): void {
    this.stopped = true;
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
    const active = [...this.viewers.entries()];
    this.viewers.clear();
    for (const [viewer, joinedAt] of active) {
      recordTuneEvent(this.db, this.channelId, joinedAt, endedAt);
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

  constructor(
    private readonly db: DB,
    private readonly deps: StreamerDeps = {},
  ) {
    this.hwCaps = deps.hwCapabilities ?? { nvenc: false, vaapi: false, gpuName: null };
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
        () => this.getHardwareInfo().active,
        (id) => {
          this.sessions.delete(id);
        },
      );
      this.sessions.set(channelId, session);
    }
    session.addViewer(res);
  }

  getViewerCount(channelId: number): number {
    return this.sessions.get(channelId)?.viewerCount ?? 0;
  }

  getTotalViewers(): number {
    let total = 0;
    for (const s of this.sessions.values()) {
      total += s.viewerCount;
    }
    return total;
  }

  stopAll(): void {
    for (const session of this.sessions.values()) {
      session.stop();
    }
    this.sessions.clear();
  }
}
