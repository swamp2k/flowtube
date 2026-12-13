import type { DB, ChannelTempo, DaypartRow, ScheduleSlotRow, TvChannelRow, VideoRow } from '../db/index.js';
import { getSettings, type AppSettings } from './settings.js';
import {
  fetchJellyfinMoviesByLibraryGenre,
  fetchJellyfinPlaylistItems,
  type JellyfinMovieItem,
} from './jellyfin.js';
import {
  fetchPlexMoviesByLibraryGenre,
  fetchPlexPlaylistItems,
} from './plex.js';
import {
  isTimeInRange,
  localMinutesOfDay,
  nextOccurrenceOfHHMM,
  toSqliteIso,
} from '../utils/time.js';

export interface RebuildOptions {
  now?: Date;
  horizonHours?: number;
  preserveCurrentSlot?: boolean;
  fetchFn?: typeof fetch;
}

export interface RebuildResult {
  channelsScheduled: number;
  slotsCreated: number;
}

interface PostPrimeConfig {
  library_id?: string;
  genre?: string;
  playlist_id?: string;
}

export interface ChannelModeConfig {
  library_id?: string;
  genre?: string;
  playlist_id?: string;
  media_type?: 'movie' | 'episode';
  live_url?: string;
  video_id?: string;
  label?: string;
  description?: string;
}

function parseTimestampMs(raw: string | null | undefined): number | null {
  if (!raw || !raw.trim()) return null;
  const trimmed = raw.trim();
  const normalized =
    trimmed.includes('T') || /[Z+-]\d{2}:?\d{2}$/.test(trimmed)
      ? trimmed
      : `${trimmed.replace(' ', 'T')}Z`;
  const ms = new Date(normalized).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function parsePostPrimeConfig(raw: string): PostPrimeConfig {
  try {
    return JSON.parse(raw || '{}') as PostPrimeConfig;
  } catch {
    return {};
  }
}

export function parseChannelModeConfig(raw: string | null | undefined): ChannelModeConfig {
  try {
    return JSON.parse(raw || '{}') as ChannelModeConfig;
  } catch {
    return {};
  }
}

export function extractYoutubeLiveTarget(cfg: ChannelModeConfig): { externalId: string; videoId: string | null } {
  const raw = (cfg.video_id || cfg.live_url || '').trim();
  if (!raw) return { externalId: '', videoId: null };
  if (/^[\w-]{11}$/.test(raw)) {
    return { externalId: raw, videoId: raw };
  }
  const m =
    raw.match(/[?&]v=([\w-]{11})/) ||
    raw.match(/youtu\.be\/([\w-]{11})/) ||
    raw.match(/\/live\/([\w-]{11})/);
  if (m?.[1]) {
    return { externalId: m[1], videoId: m[1] };
  }
  return { externalId: raw, videoId: null };
}

/**
 * Rebuild 24h+ EPG schedule for all enabled TV channels.
 */
export async function rebuildAllSchedules(
  db: DB,
  options: RebuildOptions = {},
): Promise<RebuildResult> {
  const channels = db
    .prepare('SELECT * FROM tv_channels WHERE enabled = 1 ORDER BY channel_number ASC')
    .all() as TvChannelRow[];

  let slotsCreated = 0;
  for (const ch of channels) {
    slotsCreated += await rebuildChannelSchedule(db, ch, options);
  }
  return { channelsScheduled: channels.length, slotsCreated };
}

/**
 * Rebuild EPG schedule for a single TV channel.
 */
export async function rebuildChannelSchedule(
  db: DB,
  channel: TvChannelRow,
  options: RebuildOptions = {},
): Promise<number> {
  const now = options.now ?? new Date();
  const horizonHours = options.horizonHours ?? 26;
  const preserveCurrentSlot = options.preserveCurrentSlot ?? false;
  const fetchFn = options.fetchFn ?? fetch;

  const settings = getSettings(db);
  const horizonEnd = new Date(now.getTime() + horizonHours * 3600 * 1000);

  const channelMode = channel.channel_mode || 'youtube';
  const modeCfg = parseChannelModeConfig(channel.channel_mode_config);

  // Load channel's dayparts and non-blocked videos from assigned enabled sources (for YouTube VOD channels)
  const dayparts =
    channelMode === 'youtube'
      ? (db
          .prepare('SELECT * FROM dayparts WHERE tv_channel_id = ? ORDER BY start_time ASC')
          .all(channel.id) as DaypartRow[])
      : [];

  const allVideosRaw =
    channelMode === 'youtube'
      ? (db
          .prepare(
            `SELECT v.*
             FROM videos v
             INNER JOIN channel_source_map csm ON csm.youtube_source_id = v.youtube_source_id
             INNER JOIN youtube_sources ys ON ys.id = v.youtube_source_id
             LEFT JOIN channel_video_filters cvf
               ON cvf.tv_channel_id = csm.tv_channel_id
              AND cvf.yt_video_id = v.yt_video_id
             WHERE csm.tv_channel_id = ?
               AND ys.enabled = 1
               AND v.bouncer_status != 'blocked'
               AND COALESCE(cvf.decision, 'allow') != 'reject'
             ORDER BY v.last_aired_at ASC NULLS FIRST, v.published_at DESC`,
          )
          .all(channel.id) as VideoRow[])
      : [];

  const maxAgeHours =
    channel.max_video_age_hours !== null &&
    channel.max_video_age_hours !== undefined &&
    Number(channel.max_video_age_hours) > 0
      ? Number(channel.max_video_age_hours)
      : null;
  const minPublishedMs = maxAgeHours !== null ? now.getTime() - maxAgeHours * 3600 * 1000 : null;
  const allVideos =
    minPublishedMs !== null
      ? allVideosRaw.filter((v) => {
          const pubMs = parseTimestampMs(v.published_at);
          return pubMs !== null && pubMs >= minPublishedMs;
        })
      : allVideosRaw;

  const expiresAtMs = parseTimestampMs(channel.expires_at);
  const channelTempo: ChannelTempo = channel.channel_tempo === 'news_desk' ? 'news_desk' : 'evergreen';

  // Pre-fetch Jellyfin or Plex media pool (either 24/7 mode or post-prime-time)
  let moviePool: JellyfinMovieItem[] = [];
  let movieItemType: 'jellyfin_movie' | 'plex_movie' = 'jellyfin_movie';
  const cfg = parsePostPrimeConfig(channel.post_prime_config);

  if (channelMode === 'plex_247') {
    movieItemType = 'plex_movie';
    if (modeCfg.playlist_id) {
      moviePool = await fetchPlexPlaylistItems(db, modeCfg.playlist_id, fetchFn);
    } else {
      moviePool = await fetchPlexMoviesByLibraryGenre(
        db,
        modeCfg.library_id ?? '',
        modeCfg.genre ?? '',
        fetchFn,
        { mediaType: modeCfg.media_type, limit: 100 },
      );
    }
  } else if (channelMode === 'jellyfin_247') {
    movieItemType = 'jellyfin_movie';
    if (modeCfg.playlist_id) {
      moviePool = await fetchJellyfinPlaylistItems(db, modeCfg.playlist_id, fetchFn);
    } else {
      moviePool = await fetchJellyfinMoviesByLibraryGenre(
        db,
        modeCfg.library_id ?? '',
        modeCfg.genre ?? '',
        fetchFn,
        { mediaType: modeCfg.media_type, limit: 100 },
      );
    }
  } else if (channel.post_prime_source === 'library_genre') {
    moviePool = await fetchJellyfinMoviesByLibraryGenre(
      db,
      cfg.library_id ?? '',
      cfg.genre ?? '',
      fetchFn,
    );
  } else if (channel.post_prime_source === 'playlist' && cfg.playlist_id) {
    moviePool = await fetchJellyfinPlaylistItems(db, cfg.playlist_id, fetchFn);
  } else if (channel.post_prime_source === 'plex_library_genre') {
    movieItemType = 'plex_movie';
    moviePool = await fetchPlexMoviesByLibraryGenre(
      db,
      cfg.library_id ?? '',
      cfg.genre ?? '',
      fetchFn,
    );
  } else if (channel.post_prime_source === 'plex_playlist' && cfg.playlist_id) {
    movieItemType = 'plex_movie';
    moviePool = await fetchPlexPlaylistItems(db, cfg.playlist_id, fetchFn);
  }

  // Determine starting cursor
  const nowIso = toSqliteIso(now);
  let cursor = new Date(now.getTime());

  if (preserveCurrentSlot) {
    const currentSlot = db
      .prepare(
        `SELECT * FROM schedule_slots
         WHERE tv_channel_id = ? AND start_time <= ? AND end_time > ?
         ORDER BY start_time DESC LIMIT 1`,
      )
      .get(channel.id, nowIso, nowIso) as ScheduleSlotRow | undefined;

    if (currentSlot) {
      cursor = new Date(currentSlot.end_time);
      db.prepare('DELETE FROM schedule_slots WHERE tv_channel_id = ? AND start_time >= ?').run(
        channel.id,
        currentSlot.end_time,
      );
    } else {
      db.prepare('DELETE FROM schedule_slots WHERE tv_channel_id = ?').run(channel.id);
    }
  } else {
    db.prepare('DELETE FROM schedule_slots WHERE tv_channel_id = ?').run(channel.id);
  }

  const newSlots: Array<Omit<ScheduleSlotRow, 'id'>> = [];
  const usedVideoCounts = new Map<string, number>();
  const usedMovieCounts = new Map<string, number>();
  const lastScheduledAtMs = new Map<string, number>();
  for (const v of allVideos) {
    if (v.last_aired_at) {
      const ms = new Date(v.last_aired_at.endsWith('Z') ? v.last_aired_at : `${v.last_aired_at}Z`).getTime();
      if (Number.isFinite(ms)) lastScheduledAtMs.set(v.yt_video_id, ms);
    }
  }
  let lastSourceId: number | null = null;
  let lastExternalId: string | null = null;

  const postPrimeEndHHMM = settings.maintenance_enabled ? settings.maintenance_start : '04:00';
  const graveyardEndHHMM = settings.maintenance_enabled ? settings.maintenance_start : '05:00';
  const repeatCooldownMs = Math.max(0, Number(channel.repeat_cooldown_hours ?? 24)) * 3600 * 1000;
  const allowLoopPool = channel.loop_pool !== 0;

  let safetyCounter = 0;
  const MAX_SLOTS = 500;

  while (cursor.getTime() < horizonEnd.getTime() && safetyCounter < MAX_SLOTS) {
    safetyCounter++;

    // 0. Expired temporary/event channel -> Off-Air maintenance slate
    if (expiresAtMs !== null && cursor.getTime() >= expiresAtMs) {
      const durationSec = Math.max(60, Math.round((horizonEnd.getTime() - cursor.getTime()) / 1000));
      newSlots.push({
        tv_channel_id: channel.id,
        item_type: 'maintenance',
        external_id: 'off_air',
        title: `${channel.name} — Special Broadcast Ended`,
        description: 'Special broadcast ended.',
        thumbnail_url: channel.logo_url ?? null,
        start_time: toSqliteIso(cursor),
        end_time: toSqliteIso(horizonEnd),
        duration_sec: durationSec,
      });
      cursor = horizonEnd;
      lastExternalId = 'off_air';
      continue;
    }

    const minOfDay = localMinutesOfDay(cursor);

    // 1. Daily Reset / Maintenance Window
    if (
      settings.maintenance_enabled &&
      isTimeInRange(minOfDay, settings.maintenance_start, settings.maintenance_end)
    ) {
      const maintEnd = nextOccurrenceOfHHMM(cursor, settings.maintenance_end);
      const durationSec = Math.max(60, Math.round((maintEnd.getTime() - cursor.getTime()) / 1000));
      newSlots.push({
        tv_channel_id: channel.id,
        item_type: 'maintenance',
        external_id: 'maintenance',
        title: 'Daily Schedule Reset & Maintenance',
        description:
          'FlowTube daily maintenance window — absorbing late-night overruns and realigning the 24-hour clock.',
        thumbnail_url: channel.logo_url ?? null,
        start_time: toSqliteIso(cursor),
        end_time: toSqliteIso(maintEnd),
        duration_sec: durationSec,
      });
      cursor = maintEnd;
      lastExternalId = 'maintenance';
      continue;
    }

    // 1b. Optional Per-Channel Broadcast Window (e.g. Talkshow channel airing 18:00-02:00)
    if (
      channel.broadcast_start_hour &&
      channel.broadcast_end_hour &&
      !isTimeInRange(minOfDay, channel.broadcast_start_hour, channel.broadcast_end_hour)
    ) {
      const nextAir = nextOccurrenceOfHHMM(cursor, channel.broadcast_start_hour);
      const slotEnd = new Date(Math.min(nextAir.getTime(), horizonEnd.getTime()));
      const durationSec = Math.max(60, Math.round((slotEnd.getTime() - cursor.getTime()) / 1000));
      newSlots.push({
        tv_channel_id: channel.id,
        item_type: 'maintenance',
        external_id: 'off_air',
        title: `${channel.name} — Off Air`,
        description: `Returns on air at ${channel.broadcast_start_hour}.`,
        thumbnail_url: channel.logo_url ?? null,
        start_time: toSqliteIso(cursor),
        end_time: toSqliteIso(slotEnd),
        duration_sec: durationSec,
      });
      cursor = slotEnd;
      lastExternalId = 'off_air';
      continue;
    }

    // 1c. 24/7 Live YouTube / Slow TV Channel Mode
    if (channelMode === 'youtube_live') {
      const { externalId, videoId } = extractYoutubeLiveTarget(modeCfg);
      if (!externalId) break;
      // Emit contiguous 2-hour guide blocks aligned cleanly through the horizon
      const twoHoursMs = 2 * 3600 * 1000;
      let blockEnd = new Date(Math.min(cursor.getTime() + twoHoursMs, horizonEnd.getTime()));
      if (settings.maintenance_enabled) {
        const nextMaint = nextOccurrenceOfHHMM(cursor, settings.maintenance_start);
        if (nextMaint.getTime() > cursor.getTime() && nextMaint.getTime() < blockEnd.getTime()) {
          blockEnd = nextMaint;
        }
      }
      const durationSec = Math.max(60, Math.round((blockEnd.getTime() - cursor.getTime()) / 1000));
      newSlots.push({
        tv_channel_id: channel.id,
        item_type: 'youtube_live',
        external_id: externalId,
        title: modeCfg.label?.trim() || `${channel.name} (Live)`,
        description: modeCfg.description?.trim() || '24/7 Live Broadcast',
        thumbnail_url: videoId
          ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`
          : channel.logo_url ?? null,
        start_time: toSqliteIso(cursor),
        end_time: toSqliteIso(blockEnd),
        duration_sec: durationSec,
      });
      cursor = blockEnd;
      lastExternalId = externalId;
      continue;
    }

    // 1d. 24/7 Plex or Jellyfin Channel Mode
    if (channelMode === 'plex_247' || channelMode === 'jellyfin_247') {
      if (moviePool.length === 0) break;
      const item = pickNextMovie(moviePool, usedMovieCounts, lastExternalId, channel, cursor, settings);
      if (!item) break;
      const end = new Date(cursor.getTime() + item.durationSec * 1000);
      newSlots.push({
        tv_channel_id: channel.id,
        item_type: movieItemType,
        external_id: item.id,
        title: item.title,
        description: item.description,
        thumbnail_url: item.thumbnailUrl,
        start_time: toSqliteIso(cursor),
        end_time: toSqliteIso(end),
        duration_sec: item.durationSec,
      });
      usedMovieCounts.set(item.id, (usedMovieCounts.get(item.id) ?? 0) + 1);
      lastExternalId = item.id;
      cursor = end;
      continue;
    }

    // 2. Post-Prime-Time Block
    const inPostPrime =
      channel.post_prime_source !== 'off' &&
      isTimeInRange(minOfDay, channel.post_prime_start, postPrimeEndHHMM);

    if (
      inPostPrime &&
      (channel.post_prime_source === 'library_genre' ||
        channel.post_prime_source === 'playlist' ||
        channel.post_prime_source === 'plex_library_genre' ||
        channel.post_prime_source === 'plex_playlist')
    ) {
      const movie = pickNextMovie(moviePool, usedMovieCounts, lastExternalId, channel, cursor, settings);
      if (movie) {
        const end = new Date(cursor.getTime() + movie.durationSec * 1000);
        newSlots.push({
          tv_channel_id: channel.id,
          item_type: movieItemType,
          external_id: movie.id,
          title: movie.title,
          description: movie.description,
          thumbnail_url: movie.thumbnailUrl,
          start_time: toSqliteIso(cursor),
          end_time: toSqliteIso(end),
          duration_sec: movie.durationSec,
        });
        usedMovieCounts.set(movie.id, (usedMovieCounts.get(movie.id) ?? 0) + 1);
        lastExternalId = movie.id;
        cursor = end;
        continue;
      }
    }

    // 3. Normal YouTube programming (or yt_longform during post-prime)
    if (allVideos.length === 0) {
      // No videos yet for this channel — don't loop forever
      break;
    }

    const inGraveyard = isTimeInRange(minOfDay, settings.graveyard_start_hour, graveyardEndHHMM);
    const activeDaypart = dayparts.find((dp) => isTimeInRange(minOfDay, dp.start_time, dp.end_time));

    const picked = pickNextVideo({
      allVideos,
      channelTempo,
      inGraveyard,
      inPostPrimeYtLongform: inPostPrime && channel.post_prime_source === 'yt_longform',
      activeDaypart,
      usedVideoCounts,
      lastScheduledAtMs,
      cursorMs: cursor.getTime(),
      repeatCooldownMs,
      allowLoopPool,
      lastSourceId,
      lastExternalId,
    });

    if (!picked) {
      // Pool exhausted and loop_pool=0: park channel off-air until cooldown expires (max 1h step)
      const offAirEnd = new Date(Math.min(cursor.getTime() + 3600 * 1000, horizonEnd.getTime()));
      const durationSec = Math.max(60, Math.round((offAirEnd.getTime() - cursor.getTime()) / 1000));
      newSlots.push({
        tv_channel_id: channel.id,
        item_type: 'maintenance',
        external_id: 'off_air',
        title: `${channel.name} — Off Air`,
        description: 'Awaiting fresh episodes or repeat cooldown.',
        thumbnail_url: channel.logo_url ?? null,
        start_time: toSqliteIso(cursor),
        end_time: toSqliteIso(offAirEnd),
        duration_sec: durationSec,
      });
      cursor = offAirEnd;
      lastExternalId = 'off_air';
      continue;
    }

    const end = new Date(cursor.getTime() + picked.duration_sec * 1000);
    const displayTitle =
      channel.rewrite_titles && picked.epg_title && picked.epg_title.trim().length > 0
        ? picked.epg_title.trim()
        : picked.title;
    newSlots.push({
      tv_channel_id: channel.id,
      item_type: 'youtube',
      external_id: picked.yt_video_id,
      title: displayTitle,
      description: picked.description ?? '',
      thumbnail_url: picked.thumbnail_url ?? null,
      start_time: toSqliteIso(cursor),
      end_time: toSqliteIso(end),
      duration_sec: picked.duration_sec,
    });

    usedVideoCounts.set(picked.yt_video_id, (usedVideoCounts.get(picked.yt_video_id) ?? 0) + 1);
    lastScheduledAtMs.set(picked.yt_video_id, cursor.getTime());
    lastSourceId = picked.youtube_source_id;
    lastExternalId = picked.yt_video_id;
    cursor = end;
  }

  // Persist generated slots in a transaction
  const insertSlot = db.prepare(
    `INSERT INTO schedule_slots
      (tv_channel_id, item_type, external_id, title, description, thumbnail_url, start_time, end_time, duration_sec)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const tx = db.transaction(() => {
    for (const s of newSlots) {
      insertSlot.run(
        s.tv_channel_id,
        s.item_type,
        s.external_id,
        s.title,
        s.description,
        s.thumbnail_url,
        s.start_time,
        s.end_time,
        s.duration_sec,
      );
    }
  });
  tx();

  return newSlots.length;
}

function pickNextMovie(
  pool: JellyfinMovieItem[],
  usedCounts: Map<string, number>,
  lastExternalId: string | null,
  channel: TvChannelRow,
  cursor: Date,
  settings: AppSettings,
): JellyfinMovieItem | null {
  if (pool.length === 0) return null;

  let candidates = pool;
  // If overrun is disabled, only allow movies that finish before maintenance_start
  if (!channel.allow_movie_overrun && settings.maintenance_enabled) {
    const maintStart = nextOccurrenceOfHHMM(cursor, settings.maintenance_start);
    const remainingSec = (maintStart.getTime() - cursor.getTime()) / 1000;
    const fitting = pool.filter((m) => m.durationSec <= remainingSec);
    if (fitting.length === 0) return null;
    candidates = fitting;
  }

  const sorted = [...candidates].sort((a, b) => {
    const ca = usedCounts.get(a.id) ?? 0;
    const cb = usedCounts.get(b.id) ?? 0;
    if (ca !== cb) return ca - cb;
    if (a.id === lastExternalId) return 1;
    if (b.id === lastExternalId) return -1;
    return 0;
  });
  return sorted[0] ?? null;
}

function pickNextVideo(params: {
  allVideos: VideoRow[];
  channelTempo: ChannelTempo;
  inGraveyard: boolean;
  inPostPrimeYtLongform: boolean;
  activeDaypart: DaypartRow | undefined;
  usedVideoCounts: Map<string, number>;
  lastScheduledAtMs: Map<string, number>;
  cursorMs: number;
  repeatCooldownMs: number;
  allowLoopPool: boolean;
  lastSourceId: number | null;
  lastExternalId: string | null;
}): VideoRow | null {
  const {
    allVideos,
    channelTempo,
    inGraveyard,
    inPostPrimeYtLongform,
    activeDaypart,
    usedVideoCounts,
    lastScheduledAtMs,
    cursorMs,
    repeatCooldownMs,
    allowLoopPool,
    lastSourceId,
    lastExternalId,
  } = params;

  // Enforce graveyard shift rule: graveyard videos can ONLY air during graveyard hours
  const statusAllowed = allVideos.filter((v) =>
    inGraveyard ? v.bouncer_status === 'ok' || v.bouncer_status === 'graveyard' : v.bouncer_status === 'ok',
  );
  if (statusAllowed.length === 0) return null;

  let candidates = statusAllowed;

  if (inPostPrimeYtLongform) {
    const longForm = statusAllowed.filter((v) => v.duration_sec >= 1200);
    if (longForm.length > 0) {
      candidates = longForm;
    } else {
      const byDur = [...statusAllowed].sort((a, b) => b.duration_sec - a.duration_sec);
      candidates = byDur.slice(0, Math.max(1, Math.ceil(byDur.length / 2)));
    }
  } else if (activeDaypart) {
    const dpMatches = statusAllowed.filter((v) => {
      if (activeDaypart.min_duration_sec > 0 && v.duration_sec < activeDaypart.min_duration_sec) {
        return false;
      }
      if (activeDaypart.max_duration_sec > 0 && v.duration_sec > activeDaypart.max_duration_sec) {
        return false;
      }
      if (
        activeDaypart.min_vote_ratio > 0 &&
        v.ryd_ratio !== null &&
        v.ryd_ratio < activeDaypart.min_vote_ratio
      ) {
        return false;
      }
      return true;
    });
    if (dpMatches.length > 0) {
      candidates = dpMatches;
    }
  }

  // Enforce repeat cooldown window
  if (repeatCooldownMs > 0) {
    const offCooldown = candidates.filter((v) => {
      const lastMs = lastScheduledAtMs.get(v.yt_video_id);
      return lastMs === undefined || cursorMs - lastMs >= repeatCooldownMs;
    });
    if (offCooldown.length > 0) {
      candidates = offCooldown;
    } else if (!allowLoopPool) {
      return null;
    }
  }

  // Sort by least-used / oldest-scheduled, avoiding immediate back-to-back repeat
  const sorted = [...candidates].sort((a, b) => {
    const ca = usedVideoCounts.get(a.yt_video_id) ?? 0;
    const cb = usedVideoCounts.get(b.yt_video_id) ?? 0;
    if (ca !== cb) return ca - cb;

    if (candidates.length > 1) {
      if (a.yt_video_id === lastExternalId) return 1;
      if (b.yt_video_id === lastExternalId) return -1;
    }

    if (lastSourceId !== null) {
      const aSameSrc = a.youtube_source_id === lastSourceId ? 1 : 0;
      const bSameSrc = b.youtube_source_id === lastSourceId ? 1 : 0;
      if (aSameSrc !== bSameSrc) return aSameSrc - bSameSrc;
    }

    if (channelTempo === 'news_desk') {
      const pubDiff = (parseTimestampMs(b.published_at) ?? 0) - (parseTimestampMs(a.published_at) ?? 0);
      if (pubDiff !== 0) return pubDiff;
    }

    const aAired = lastScheduledAtMs.get(a.yt_video_id) ?? 0;
    const bAired = lastScheduledAtMs.get(b.yt_video_id) ?? 0;
    if (aAired !== bAired) return aAired - bAired;

    return (parseTimestampMs(b.published_at) ?? 0) - (parseTimestampMs(a.published_at) ?? 0);
  });

  return sorted[0] ?? null;
}

/**
 * Look up the currently airing schedule slot for a channel at `now`.
 */
export function getCurrentSlot(
  db: DB,
  channelId: number,
  now: Date = new Date(),
): ScheduleSlotRow | null {
  const iso = toSqliteIso(now);
  const slot = db
    .prepare(
      `SELECT * FROM schedule_slots
       WHERE tv_channel_id = ? AND start_time <= ? AND end_time > ?
       ORDER BY start_time DESC LIMIT 1`,
    )
    .get(channelId, iso, iso) as ScheduleSlotRow | undefined;
  return slot ?? null;
}
