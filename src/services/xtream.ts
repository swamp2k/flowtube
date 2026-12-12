import type { DB, ScheduleSlotRow, TvChannelRow } from '../db/index.js';
import { getSettings } from './settings.js';

export interface XtreamCategory {
  category_id: string;
  category_name: string;
  parent_id: number;
}

function channelModeCategory(mode: TvChannelRow['channel_mode'] | null | undefined): { id: string; name: string } {
  if (mode === 'plex_247') return { id: '2', name: '24/7 Plex' };
  if (mode === 'jellyfin_247') return { id: '3', name: '24/7 Jellyfin' };
  if (mode === 'youtube_live') return { id: '4', name: '24/7 Live' };
  return { id: '1', name: 'YouTube Cable' };
}

function resolveLogoUrl(logoUrl: string | null, channelId: number, baseUrl: string): string {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const trimmed = logoUrl?.trim() ?? '';
  if (trimmed) {
    return trimmed.startsWith('/') ? `${cleanBase}${trimmed}` : trimmed;
  }
  return `${cleanBase}/art/channel/${channelId}.png`;
}

/**
 * Verify Xtream Codes username/password against saved settings.
 * No length or complexity restrictions. If `xtream_password` is blank, any password is accepted.
 */
export function verifyXtreamAuth(db: DB, username: string | undefined, password: string | undefined): boolean {
  const settings = getSettings(db);
  const expectedPass = settings.xtream_password;
  const expectedUser = settings.xtream_username.trim();

  // Blank configured password = open LAN mode (accept any credentials)
  if (expectedPass === '') {
    return true;
  }

  if ((password ?? '') !== expectedPass) {
    return false;
  }

  if (expectedUser !== '' && (username ?? '').trim().toLowerCase() !== expectedUser.toLowerCase()) {
    return false;
  }

  return true;
}

function formatXtreamTime(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function buildXtreamAuthResponse(params: {
  baseUrl: string;
  username: string;
  password: string;
  maxConnections: number;
  activeConnections: number;
  now?: Date;
}) {
  const now = params.now ?? new Date();
  let hostname = 'localhost';
  let port = '8484';
  let protocol = 'http';
  try {
    const parsed = new URL(params.baseUrl);
    hostname = parsed.hostname;
    protocol = parsed.protocol.replace(/:$/, '') || 'http';
    port = parsed.port || (protocol === 'https' ? '443' : '80');
  } catch {
    // keep fallback
  }

  return {
    user_info: {
      username: params.username,
      password: params.password,
      message: 'Welcome to FlowTube',
      auth: 1,
      status: 'Active',
      exp_date: null,
      is_trial: '0',
      active_cons: String(params.activeConnections),
      created_at: String(Math.floor(now.getTime() / 1000)),
      max_connections: String(params.maxConnections),
      allowed_output_formats: ['ts'],
    },
    server_info: {
      url: hostname,
      port,
      https_port: protocol === 'https' ? port : '443',
      server_protocol: protocol,
      rtmp_port: '8880',
      timezone: process.env.TZ || 'UTC',
      timestamp_now: Math.floor(now.getTime() / 1000),
      time_now: formatXtreamTime(now),
    },
  };
}

export function getXtreamLiveCategories(db: DB): XtreamCategory[] {
  const rows = db
    .prepare('SELECT DISTINCT channel_mode FROM tv_channels WHERE enabled = 1')
    .all() as Array<{ channel_mode: TvChannelRow['channel_mode'] | null }>;

  const seen = new Map<string, XtreamCategory>();
  for (const r of rows) {
    const cat = channelModeCategory(r.channel_mode);
    if (!seen.has(cat.id)) {
      seen.set(cat.id, { category_id: cat.id, category_name: cat.name, parent_id: 0 });
    }
  }
  if (seen.size === 0) {
    return [{ category_id: '1', category_name: 'YouTube Cable', parent_id: 0 }];
  }
  return [...seen.values()].sort((a, b) => Number(a.category_id) - Number(b.category_id));
}

export function getXtreamLiveStreams(db: DB, baseUrl: string, categoryId?: string) {
  const channels = db
    .prepare('SELECT * FROM tv_channels WHERE enabled = 1 ORDER BY channel_number ASC')
    .all() as TvChannelRow[];

  const addedTs = String(Math.floor(Date.now() / 1000));
  return channels
    .filter((ch) => !categoryId || channelModeCategory(ch.channel_mode).id === categoryId)
    .map((ch) => {
      const cat = channelModeCategory(ch.channel_mode);
      return {
        num: ch.channel_number,
        name: ch.name,
        stream_type: 'live',
        stream_id: ch.id,
        stream_icon: resolveLogoUrl(ch.logo_url, ch.id, baseUrl),
        epg_channel_id: `flowtube.${ch.channel_number}`,
        added: addedTs,
        is_adult: '0',
        category_id: cat.id,
        category_ids: [Number(cat.id)],
        custom_sid: '',
        tv_archive: 0,
        direct_source: '',
        tv_archive_duration: 0,
      };
    });
}

export function getXtreamEpgListings(
  db: DB,
  channelId: number,
  options: { limit?: number; now?: Date } = {},
) {
  const now = options.now ?? new Date();
  const limit = Math.max(1, Math.min(options.limit ?? 10, 100));
  const ch = db
    .prepare('SELECT channel_number FROM tv_channels WHERE id = ?')
    .get(channelId) as { channel_number: number } | undefined;

  if (!ch) return { epg_listings: [] };

  const slots = db
    .prepare(
      `SELECT * FROM schedule_slots
       WHERE tv_channel_id = ? AND end_time > ?
       ORDER BY start_time ASC LIMIT ?`,
    )
    .all(channelId, now.toISOString(), limit) as ScheduleSlotRow[];

  const nowMs = now.getTime();
  return {
    epg_listings: slots.map((s) => {
      const startDate = new Date(s.start_time);
      const endDate = new Date(s.end_time);
      const isNow = startDate.getTime() <= nowMs && endDate.getTime() > nowMs;
      return {
        id: String(s.id),
        epg_id: String(ch.channel_number),
        title: Buffer.from(s.title || '', 'utf8').toString('base64'),
        lang: 'en',
        start: formatXtreamTime(startDate),
        end: formatXtreamTime(endDate),
        description: Buffer.from((s.description || '').slice(0, 500), 'utf8').toString('base64'),
        channel_id: `flowtube.${ch.channel_number}`,
        start_timestamp: String(Math.floor(startDate.getTime() / 1000)),
        stop_timestamp: String(Math.floor(endDate.getTime() / 1000)),
        now_playing: isNow ? 1 : 0,
        has_archive: 0,
      };
    }),
  };
}
