import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import type {
  ChannelTempo,
  DB,
  DaypartRow,
  DirectorDraftRow,
  ScheduleSlotRow,
  TvChannelRow,
  YoutubeSourceRow,
} from '../db/index.js';
import { getSettings, updateSettings, type AppSettings } from '../services/settings.js';
import { reevaluateAllVideos } from '../services/bouncer.js';
import {
  buildRssUrl,
  parseQuickGrabJson,
  parseTakeoutCsv,
  pollAllSources,
  pollSource,
  pruneLegacyShorts,
  resolveChannelInput,
  searchYoutubeChannels,
  upsertSources,
  type ParsedChannelInput,
} from '../services/youtube.js';
import { getCurrentSlot, rebuildAllSchedules, rebuildChannelSchedule } from '../services/scheduler.js';
import { rewritePendingTitles } from '../services/titleRewriter.js';
import { evaluatePendingChannelFilters } from '../services/topicFilter.js';
import {
  applyDirectorDraft,
  applyScoutChannelDraft,
  discardDirectorDraft,
  getScoutJob,
  listDirectorDrafts,
  proposeInitialLineup,
  startScoutChannelJob,
  type ScoutedChannelProposal,
} from '../services/director.js';
import { runDirectorRatingsReview } from '../services/ratingsReview.js';
import { testPaseoConnection } from '../services/llm.js';
import {
  listJellyfinGenres,
  listJellyfinLibraries,
  listJellyfinPlaylists,
  testJellyfinConnection,
} from '../services/jellyfin.js';
import {
  listPlexGenres,
  listPlexLibraries,
  listPlexPlaylists,
  testPlexConnection,
} from '../services/plex.js';
import {
  getCopyarrStatus,
  listArrIndexers,
  listArrQualityProfiles,
  testArrConnection,
} from '../services/arrClients.js';
import {
  addManualAcquisitionPlan,
  advanceAcquisitionsPipeline,
  getAcquisitionsOverview,
  grabPlannedAcquisition,
  previewPublicReleaseForAcquisition,
  scoutAcquisitionsWithDirector,
} from '../services/acquisitions.js';
import type { StreamManager } from '../services/streamer.js';
import {
  ALLOWED_LOGO_MIME_TYPES,
  MAX_LOGO_UPLOAD_BYTES,
  removeChannelLogoFiles,
  resolveLogosDir,
} from '../services/posters.js';
import { toSqliteIso } from '../utils/time.js';

export function registerApiRoutes(
  app: FastifyInstance,
  db: DB,
  streamer: StreamManager,
  config?: Pick<AppConfig, 'dbPath' | 'cacheDir'>,
): void {
  const logosDir = resolveLogosDir(config ?? { dbPath: ':memory:', cacheDir: '/tmp/flowtube-cache' });
  // Health check
  app.get('/api/health', async () => ({ ok: true, time: new Date().toISOString() }));

  // Live Status View: currently airing per channel, next up, active viewers, counts
  app.get('/api/status', async () => {
    const now = new Date();
    const nowIso = toSqliteIso(now);

    const channels = db
      .prepare('SELECT * FROM tv_channels ORDER BY channel_number ASC')
      .all() as TvChannelRow[];

    const channelStatuses = channels.map((ch) => {
      const current = getCurrentSlot(db, ch.id, now);
      const next = db
        .prepare(
          `SELECT * FROM schedule_slots
           WHERE tv_channel_id = ? AND start_time >= ?
           ORDER BY start_time ASC LIMIT 1`,
        )
        .get(ch.id, current ? current.end_time : nowIso) as ScheduleSlotRow | undefined;

      const sourceCount = (
        db
          .prepare('SELECT COUNT(*) as c FROM channel_source_map WHERE tv_channel_id = ?')
          .get(ch.id) as { c: number }
      ).c;

      return {
        channel: ch,
        viewers: streamer.getViewerCount(ch.id),
        sourceCount,
        currentSlot: current,
        nextSlot: next ?? null,
      };
    });

    const stats = {
      totalChannels: channels.length,
      totalSources: (db.prepare('SELECT COUNT(*) as c FROM youtube_sources').get() as { c: number }).c,
      totalVideos: (db.prepare('SELECT COUNT(*) as c FROM videos').get() as { c: number }).c,
      graveyardVideos: (
        db.prepare("SELECT COUNT(*) as c FROM videos WHERE bouncer_status = 'graveyard'").get() as { c: number }
      ).c,
      blockedVideos: (
        db.prepare("SELECT COUNT(*) as c FROM videos WHERE bouncer_status = 'blocked'").get() as { c: number }
      ).c,
      activeViewers: streamer.getTotalViewers(),
    };

    return { now: nowIso, stats, hardware: streamer.getHardwareInfo(), channels: channelStatuses };
  });

  // Settings
  app.get('/api/settings', async () => getSettings(db));

  app.put<{ Body: Partial<AppSettings> }>('/api/settings', async (req) => {
    const before = getSettings(db);
    const updated = updateSettings(db, req.body ?? {});

    // Re-evaluate vote bouncer statuses if bouncer settings changed
    const bouncerChanged =
      before.vote_bouncer_min_ratio !== updated.vote_bouncer_min_ratio ||
      before.vote_bouncer_action !== updated.vote_bouncer_action;
    if (bouncerChanged) {
      reevaluateAllVideos(db);
    }

    // Apply subtitle setting changes immediately to any live viewer sessions
    const subtitlesChanged =
      before.subtitles_enabled !== updated.subtitles_enabled ||
      before.subtitles_language !== updated.subtitles_language ||
      before.subtitles_youtube_mode !== updated.subtitles_youtube_mode;
    if (subtitlesChanged) {
      streamer.restartActiveSessions();
    }

    return updated;
  });

  // YouTube Sources (Subscriptions)
  app.get('/api/sources', async () => {
    const sources = db
      .prepare(
        `SELECT ys.*,
                (SELECT COUNT(*) FROM videos v WHERE v.youtube_source_id = ys.id) AS video_count,
                (SELECT COUNT(*) FROM videos v WHERE v.youtube_source_id = ys.id AND v.bouncer_status = 'blocked') AS blocked_count,
                (SELECT COUNT(*) FROM videos v WHERE v.youtube_source_id = ys.id AND v.bouncer_status = 'graveyard') AS graveyard_count
         FROM youtube_sources ys
         ORDER BY ys.name COLLATE NOCASE ASC`,
      )
      .all();
    return sources;
  });

  // Search YouTube channels by name (no API key or personal cookies)
  app.get<{ Querystring: { q?: string } }>('/api/sources/search', async (req) => {
    const q = req.query.q?.trim() ?? '';
    if (!q) return [];
    return await searchYoutubeChannels(q);
  });

  // Quick-add a single resolved channel (e.g. from Search results)
  app.post<{ Body: { ytChannelId: string; name?: string } }>('/api/sources', async (req, reply) => {
    const ytChannelId = req.body?.ytChannelId?.trim() ?? '';
    if (!/^UC[\w-]{20,}$/.test(ytChannelId)) {
      return reply.code(400).send({ error: 'Valid UC... ytChannelId is required' });
    }
    const name = req.body?.name?.trim() || ytChannelId;
    const res = upsertSources(db, [{ ytChannelId, name, rssUrl: buildRssUrl(ytChannelId) }]);
    return res;
  });

  // Import via Quick-Grab JSON, Google Takeout CSV, or Smart Paste (video URLs, @handles, channel URLs, UC IDs)
  app.post<{
    Body: {
      mode: 'json' | 'csv' | 'urls';
      content: string;
    };
  }>('/api/sources/import', async (req, reply) => {
    const { mode, content } = req.body ?? {};
    if (!content || typeof content !== 'string') {
      return reply.code(400).send({ error: 'content is required' });
    }

    let parsed: ParsedChannelInput[] = [];
    const failed: string[] = [];

    if (mode === 'json') {
      try {
        const out = await parseQuickGrabJson(content);
        parsed = out.parsed;
        failed.push(...out.failed);
      } catch (err) {
        return reply.code(400).send({ error: err instanceof Error ? err.message : 'Invalid JSON' });
      }
    } else if (mode === 'csv') {
      parsed = parseTakeoutCsv(content);
    } else if (mode === 'urls') {
      const lines = content
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      for (const line of lines) {
        const resolved = await resolveChannelInput(line);
        if (resolved) parsed.push(resolved);
        else failed.push(line);
      }
    } else {
      return reply.code(400).send({ error: 'Invalid import mode (use json, csv, or urls)' });
    }

    const result = upsertSources(db, parsed);
    return { ...result, failed };
  });

  app.patch<{ Params: { id: string }; Body: { enabled?: boolean; name?: string } }>(
    '/api/sources/:id',
    async (req, reply) => {
      const id = Number(req.params.id);
      const existing = db.prepare('SELECT * FROM youtube_sources WHERE id = ?').get(id) as
        | YoutubeSourceRow
        | undefined;
      if (!existing) return reply.code(404).send({ error: 'Source not found' });

      const name = req.body?.name?.trim() || existing.name;
      const enabled = req.body?.enabled !== undefined ? (req.body.enabled ? 1 : 0) : existing.enabled;
      db.prepare('UPDATE youtube_sources SET name = ?, enabled = ? WHERE id = ?').run(name, enabled, id);
      return db.prepare('SELECT * FROM youtube_sources WHERE id = ?').get(id);
    },
  );

  app.delete<{ Params: { id: string } }>('/api/sources/:id', async (req) => {
    const id = Number(req.params.id);
    db.prepare('DELETE FROM youtube_sources WHERE id = ?').run(id);
    return { deleted: true };
  });

  app.post('/api/sources/poll', async () => {
    const res = await pollAllSources(db);
    return res;
  });

  app.post<{ Params: { id: string } }>('/api/sources/:id/poll', async (req, reply) => {
    const id = Number(req.params.id);
    const source = db.prepare('SELECT * FROM youtube_sources WHERE id = ?').get(id) as
      | YoutubeSourceRow
      | undefined;
    if (!source) return reply.code(404).send({ error: 'Source not found' });
    const res = await pollSource(db, source);
    let titlesRewritten = 0;
    let filtersEvaluated = 0;
    if (res.addedVideoIds.length > 0) {
      const rw = await rewritePendingTitles(db, { videoIds: res.addedVideoIds });
      titlesRewritten = rw.rewritten;
      const tf = await evaluatePendingChannelFilters(db, { videoIds: res.addedVideoIds });
      filtersEvaluated = tf.allowed + tf.rejected;
    }
    return { ...res, titlesRewritten, filtersEvaluated };
  });

  // Prune legacy YouTube Shorts from cached videos + rebuild future EPG
  app.post<{ Body?: { verifyBorderline?: boolean } }>('/api/sources/prune-shorts', async (req) => {
    const prune = await pruneLegacyShorts(db, {
      verifyBorderline: req.body?.verifyBorderline ?? true,
    });
    const schedule =
      prune.pruned > 0
        ? await rebuildAllSchedules(db, { preserveCurrentSlot: true })
        : { channelsScheduled: 0, slotsCreated: 0 };
    return { ...prune, schedule };
  });

  // Batch-rewrite pending titles for channels with rewrite_titles enabled
  app.post('/api/titles/rewrite', async () => {
    return await rewritePendingTitles(db);
  });

  // AI TV Director (draft-only — never auto-publishes to live lineup)
  app.post<{ Body?: { targetChannels?: number } }>('/api/director/propose', async (req, reply) => {
    const res = await proposeInitialLineup(db, {
      targetChannels: req.body?.targetChannels,
    });
    if (!res.ok) {
      return reply.code(res.disabled ? 400 : 502).send({
        error: res.error,
        disabled: Boolean(res.disabled),
      });
    }
    return reply.code(201).send(res);
  });

  // Async AI Director "Scout a Channel" workflow (draft-only)
  app.post<{ Body?: { topic?: string; tempoHint?: 'auto' | 'evergreen' | 'news_desk' } }>(
    '/api/director/scout',
    async (req, reply) => {
      const topic = req.body?.topic?.trim() ?? '';
      if (!topic) {
        return reply.code(400).send({ error: 'topic is required' });
      }
      const settings = getSettings(db);
      if (settings.llm_provider === 'disabled') {
        return reply.code(400).send({
          error: 'LLM provider is disabled. Configure an AI provider in Settings first.',
          disabled: true,
        });
      }
      const tempoHint =
        req.body?.tempoHint === 'evergreen' || req.body?.tempoHint === 'news_desk'
          ? req.body.tempoHint
          : 'auto';
      const job = startScoutChannelJob(db, { topic, tempoHint });
      return reply.code(202).send(job);
    },
  );

  app.get<{ Params: { jobId: string } }>('/api/director/scout/:jobId', async (req, reply) => {
    const job = getScoutJob(req.params.jobId);
    if (!job) {
      return reply.code(404).send({ error: 'Scout job not found' });
    }
    return job;
  });

  app.get('/api/director/drafts', async () => {
    const drafts = listDirectorDrafts(db);
    const latestPending = drafts.find((d) => d.status === 'pending') ?? null;
    return { drafts, latestPending };
  });

  app.post<{
    Params: { id: string };
    Body?: { channels?: unknown; scoutChannel?: Partial<ScoutedChannelProposal> };
  }>('/api/director/drafts/:id/apply', async (req, reply) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return reply.code(400).send({ error: 'Invalid draft id' });
    }
    try {
      const draftRow = db.prepare('SELECT kind FROM director_drafts WHERE id = ?').get(id) as
        | Pick<DirectorDraftRow, 'kind'>
        | undefined;
      if (!draftRow) {
        return reply.code(404).send({ error: 'Director draft not found.' });
      }
      if (draftRow.kind === 'scout_channel') {
        const result = await applyScoutChannelDraft(db, id, req.body?.scoutChannel);
        return result;
      }
      const result = await applyDirectorDraft(db, id, req.body?.channels);
      return result;
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post<{ Params: { id: string } }>('/api/director/drafts/:id/discard', async (req, reply) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return reply.code(400).send({ error: 'Invalid draft id' });
    }
    try {
      const draft = discardDirectorDraft(db, id);
      return { draft };
    } catch (err) {
      return reply.code(404).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Manual trigger for the 14-day Director Ratings Memo + Discord webhook
  app.post('/api/director/review', async (req, reply) => {
    const proto = (req.headers['x-forwarded-proto'] as string) || req.protocol || 'http';
    const host = (req.headers['x-forwarded-host'] as string) || req.headers.host || '';
    const fallbackPublicUrl = host ? `${proto}://${host}` : '';
    const res = await runDirectorRatingsReview(db, { fallbackPublicUrl });
    if (!res.ok) {
      return reply.code(res.disabled ? 400 : 502).send({
        error: res.error,
        disabled: Boolean(res.disabled),
      });
    }
    return reply.code(200).send(res);
  });

  // TV Channels
  app.get('/api/channels', async () => {
    const channels = db
      .prepare('SELECT * FROM tv_channels ORDER BY channel_number ASC')
      .all() as TvChannelRow[];

    return channels.map((ch) => {
      const sourceIds = (
        db
          .prepare('SELECT youtube_source_id FROM channel_source_map WHERE tv_channel_id = ?')
          .all(ch.id) as Array<{ youtube_source_id: number }>
      ).map((r) => r.youtube_source_id);

      const dayparts = db
        .prepare('SELECT * FROM dayparts WHERE tv_channel_id = ? ORDER BY start_time ASC')
        .all(ch.id) as DaypartRow[];

      return { ...ch, sourceIds, dayparts };
    });
  });

  app.post<{
    Body: {
      channel_number: number;
      name: string;
      logo_url?: string | null;
      channel_mode?: TvChannelRow['channel_mode'];
      channel_mode_config?: Record<string, unknown>;
      post_prime_source?: TvChannelRow['post_prime_source'];
      post_prime_config?: Record<string, unknown>;
      post_prime_start?: string;
      allow_movie_overrun?: boolean;
      enabled?: boolean;
      rewrite_titles?: boolean;
      loop_pool?: boolean;
      repeat_cooldown_hours?: number;
      broadcast_start_hour?: string | null;
      broadcast_end_hour?: string | null;
      show_bible?: string | null;
      channel_tempo?: ChannelTempo;
      max_video_age_hours?: number | null;
      expires_at?: string | null;
      scout_topic?: string | null;
      overnight_scout_enabled?: boolean;
      overnight_scout_auto_apply?: boolean;
      scout_recency?: TvChannelRow['scout_recency'];
      sourceIds?: number[];
    };
  }>('/api/channels', async (req, reply) => {
    const b = req.body;
    if (!b?.name?.trim() || !Number.isInteger(Number(b.channel_number))) {
      return reply.code(400).send({ error: 'channel_number (integer) and name are required' });
    }

    const maxAgeHours =
      b.max_video_age_hours !== undefined &&
      b.max_video_age_hours !== null &&
      Number(b.max_video_age_hours) > 0
        ? Math.round(Number(b.max_video_age_hours))
        : null;
    const expiresAt = (() => {
      if (!b.expires_at?.trim()) return null;
      const d = new Date(b.expires_at.trim());
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    })();
    const channelTempo: ChannelTempo = b.channel_tempo === 'news_desk' ? 'news_desk' : 'evergreen';
    const validRecencies = new Set(['auto', 'hour', 'today', 'week', 'month', 'any']);
    const scoutRecency =
      b.scout_recency && validRecencies.has(b.scout_recency) ? b.scout_recency : 'auto';

    try {
      const info = db
        .prepare(
          `INSERT INTO tv_channels
            (channel_number, name, logo_url, channel_mode, channel_mode_config, post_prime_source, post_prime_config, post_prime_start, allow_movie_overrun, enabled, rewrite_titles, loop_pool, repeat_cooldown_hours, broadcast_start_hour, broadcast_end_hour, show_bible, channel_tempo, max_video_age_hours, expires_at, scout_topic, overnight_scout_enabled, overnight_scout_auto_apply, scout_recency)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          Number(b.channel_number),
          b.name.trim(),
          b.logo_url?.trim() || null,
          b.channel_mode ?? 'youtube',
          JSON.stringify(b.channel_mode_config ?? {}),
          b.post_prime_source ?? 'off',
          JSON.stringify(b.post_prime_config ?? {}),
          b.post_prime_start ?? '22:30',
          b.allow_movie_overrun === false ? 0 : 1,
          b.enabled === false ? 0 : 1,
          b.rewrite_titles ? 1 : 0,
          b.loop_pool === false ? 0 : 1,
          b.repeat_cooldown_hours !== undefined ? Number(b.repeat_cooldown_hours) : 24,
          b.broadcast_start_hour?.trim() || null,
          b.broadcast_end_hour?.trim() || null,
          b.show_bible?.trim() || null,
          channelTempo,
          maxAgeHours,
          expiresAt,
          b.scout_topic?.trim() || null,
          b.overnight_scout_enabled ? 1 : 0,
          b.overnight_scout_auto_apply ? 1 : 0,
          scoutRecency,
        );

      const channelId = Number(info.lastInsertRowid);
      if (Array.isArray(b.sourceIds) && b.sourceIds.length > 0) {
        const mapStmt = db.prepare(
          'INSERT OR IGNORE INTO channel_source_map (tv_channel_id, youtube_source_id) VALUES (?, ?)',
        );
        for (const sid of b.sourceIds) mapStmt.run(channelId, Number(sid));
      }

      const created = db.prepare('SELECT * FROM tv_channels WHERE id = ?').get(channelId);
      return reply.code(201).send(created);
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.put<{
    Params: { id: string };
    Body: {
      channel_number?: number;
      name?: string;
      logo_url?: string | null;
      channel_mode?: TvChannelRow['channel_mode'];
      channel_mode_config?: Record<string, unknown>;
      post_prime_source?: TvChannelRow['post_prime_source'];
      post_prime_config?: Record<string, unknown>;
      post_prime_start?: string;
      allow_movie_overrun?: boolean;
      enabled?: boolean;
      rewrite_titles?: boolean;
      loop_pool?: boolean;
      repeat_cooldown_hours?: number;
      broadcast_start_hour?: string | null;
      broadcast_end_hour?: string | null;
      show_bible?: string | null;
      channel_tempo?: ChannelTempo;
      max_video_age_hours?: number | null;
      expires_at?: string | null;
      scout_topic?: string | null;
      overnight_scout_enabled?: boolean;
      overnight_scout_auto_apply?: boolean;
      scout_recency?: TvChannelRow['scout_recency'];
      sourceIds?: number[];
    };
  }>('/api/channels/:id', async (req, reply) => {
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT * FROM tv_channels WHERE id = ?').get(id) as
      | TvChannelRow
      | undefined;
    if (!existing) return reply.code(404).send({ error: 'Channel not found' });

    const b = req.body ?? {};
    const nextMaxAge =
      b.max_video_age_hours !== undefined
        ? b.max_video_age_hours !== null && Number(b.max_video_age_hours) > 0
          ? Math.round(Number(b.max_video_age_hours))
          : null
        : existing.max_video_age_hours;
    const nextExpiresAt =
      b.expires_at !== undefined
        ? (() => {
            if (!b.expires_at?.trim()) return null;
            const d = new Date(b.expires_at.trim());
            return Number.isNaN(d.getTime()) ? null : d.toISOString();
          })()
        : existing.expires_at;
    const nextTempo: ChannelTempo =
      b.channel_tempo !== undefined
        ? b.channel_tempo === 'news_desk'
          ? 'news_desk'
          : 'evergreen'
        : existing.channel_tempo || 'evergreen';
    const validRecencies = new Set(['auto', 'hour', 'today', 'week', 'month', 'any']);
    const nextScoutRecency =
      b.scout_recency !== undefined && validRecencies.has(b.scout_recency)
        ? b.scout_recency
        : existing.scout_recency || 'auto';

    const tx = db.transaction(() => {
      db.prepare(
        `UPDATE tv_channels
         SET channel_number = ?, name = ?, logo_url = ?, channel_mode = ?, channel_mode_config = ?,
             post_prime_source = ?, post_prime_config = ?, post_prime_start = ?, allow_movie_overrun = ?, enabled = ?,
             rewrite_titles = ?, loop_pool = ?, repeat_cooldown_hours = ?,
             broadcast_start_hour = ?, broadcast_end_hour = ?,
             show_bible = ?, channel_tempo = ?, max_video_age_hours = ?, expires_at = ?,
             scout_topic = ?, overnight_scout_enabled = ?, overnight_scout_auto_apply = ?, scout_recency = ?
         WHERE id = ?`,
      ).run(
        b.channel_number !== undefined ? Number(b.channel_number) : existing.channel_number,
        b.name !== undefined ? b.name.trim() : existing.name,
        b.logo_url !== undefined ? (b.logo_url?.trim() || null) : existing.logo_url,
        b.channel_mode ?? existing.channel_mode ?? 'youtube',
        b.channel_mode_config !== undefined
          ? JSON.stringify(b.channel_mode_config)
          : existing.channel_mode_config ?? '{}',
        b.post_prime_source ?? existing.post_prime_source,
        b.post_prime_config !== undefined ? JSON.stringify(b.post_prime_config) : existing.post_prime_config,
        b.post_prime_start ?? existing.post_prime_start,
        b.allow_movie_overrun !== undefined ? (b.allow_movie_overrun ? 1 : 0) : existing.allow_movie_overrun,
        b.enabled !== undefined ? (b.enabled ? 1 : 0) : existing.enabled,
        b.rewrite_titles !== undefined ? (b.rewrite_titles ? 1 : 0) : existing.rewrite_titles,
        b.loop_pool !== undefined ? (b.loop_pool ? 1 : 0) : existing.loop_pool,
        b.repeat_cooldown_hours !== undefined ? Number(b.repeat_cooldown_hours) : existing.repeat_cooldown_hours,
        b.broadcast_start_hour !== undefined ? (b.broadcast_start_hour?.trim() || null) : existing.broadcast_start_hour,
        b.broadcast_end_hour !== undefined ? (b.broadcast_end_hour?.trim() || null) : existing.broadcast_end_hour,
        b.show_bible !== undefined ? (b.show_bible?.trim() || null) : existing.show_bible,
        nextTempo,
        nextMaxAge,
        nextExpiresAt,
        b.scout_topic !== undefined ? (b.scout_topic?.trim() || null) : existing.scout_topic,
        b.overnight_scout_enabled !== undefined
          ? b.overnight_scout_enabled
            ? 1
            : 0
          : existing.overnight_scout_enabled,
        b.overnight_scout_auto_apply !== undefined
          ? b.overnight_scout_auto_apply
            ? 1
            : 0
          : existing.overnight_scout_auto_apply ?? 0,
        nextScoutRecency,
        id,
      );

      if (Array.isArray(b.sourceIds)) {
        db.prepare('DELETE FROM channel_source_map WHERE tv_channel_id = ?').run(id);
        const ins = db.prepare(
          'INSERT OR IGNORE INTO channel_source_map (tv_channel_id, youtube_source_id) VALUES (?, ?)',
        );
        for (const sid of b.sourceIds) ins.run(id, Number(sid));
      }
    });

    try {
      tx();
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }

    const updated = db.prepare('SELECT * FROM tv_channels WHERE id = ?').get(id) as TvChannelRow;
    const sourceIds = (
      db
        .prepare('SELECT youtube_source_id FROM channel_source_map WHERE tv_channel_id = ?')
        .all(id) as Array<{ youtube_source_id: number }>
    ).map((r) => r.youtube_source_id);
    const dayparts = db
      .prepare('SELECT * FROM dayparts WHERE tv_channel_id = ? ORDER BY start_time ASC')
      .all(id);
    return { ...updated, sourceIds, dayparts };
  });

  app.delete<{ Params: { id: string } }>('/api/channels/:id', async (req) => {
    const id = Number(req.params.id);
    removeChannelLogoFiles(logosDir, id);
    db.prepare('DELETE FROM tv_channels WHERE id = ?').run(id);
    return { deleted: true };
  });

  // Upload a persistent channel logo image (PNG, JPG, WebP, GIF, SVG — max 2 MB)
  app.post<{ Params: { id: string } }>('/api/channels/:id/logo', async (req, reply) => {
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT id FROM tv_channels WHERE id = ?').get(id) as
      | { id: number }
      | undefined;
    if (!existing) return reply.code(404).send({ error: 'Channel not found' });

    const file = await req.file({ limits: { fileSize: MAX_LOGO_UPLOAD_BYTES } });
    if (!file) {
      return reply.code(400).send({ error: 'No image file uploaded (expected multipart field)' });
    }

    const ext = ALLOWED_LOGO_MIME_TYPES[file.mimetype];
    if (!ext) {
      // Drain stream so connection closes cleanly
      await file.toBuffer().catch(() => {});
      return reply.code(400).send({
        error: `Unsupported image type "${file.mimetype}". Allowed: PNG, JPEG, WebP, GIF, SVG.`,
      });
    }

    let buf: Buffer;
    try {
      buf = await file.toBuffer();
    } catch {
      return reply.code(413).send({ error: 'Logo file is too large (max 2 MB).' });
    }

    if (buf.byteLength === 0) {
      return reply.code(400).send({ error: 'Uploaded file is empty.' });
    }
    if (buf.byteLength > MAX_LOGO_UPLOAD_BYTES) {
      return reply.code(413).send({ error: 'Logo file is too large (max 2 MB).' });
    }

    removeChannelLogoFiles(logosDir, id);
    const filename = `ch-${id}-${Date.now()}.${ext}`;
    fs.writeFileSync(path.join(logosDir, filename), buf);

    const logoUrl = `/art/uploads/${filename}`;
    db.prepare('UPDATE tv_channels SET logo_url = ? WHERE id = ?').run(logoUrl, id);
    return { ok: true, logo_url: logoUrl };
  });

  // Remove uploaded/custom channel logo and revert to auto-generated broadcast badge
  app.delete<{ Params: { id: string } }>('/api/channels/:id/logo', async (req, reply) => {
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT id FROM tv_channels WHERE id = ?').get(id) as
      | { id: number }
      | undefined;
    if (!existing) return reply.code(404).send({ error: 'Channel not found' });

    removeChannelLogoFiles(logosDir, id);
    db.prepare('UPDATE tv_channels SET logo_url = NULL WHERE id = ?').run(id);
    return { ok: true, logo_url: null };
  });

  // Manually trigger or re-run Show Bible filtering for a channel and refresh its future schedule
  app.post<{ Params: { id: string }; Body?: { forceReevaluate?: boolean } }>(
    '/api/channels/:id/filter-eval',
    async (req, reply) => {
      const id = Number(req.params.id);
      const ch = db.prepare('SELECT * FROM tv_channels WHERE id = ?').get(id) as
        | TvChannelRow
        | undefined;
      if (!ch) return reply.code(404).send({ error: 'Channel not found' });
      if (!ch.show_bible || !ch.show_bible.trim()) {
        return reply.code(400).send({ error: 'Channel has no Show Bible configured.' });
      }
      const filterRes = await evaluatePendingChannelFilters(db, {
        channelId: id,
        forceReevaluate: req.body?.forceReevaluate !== false,
      });
      if (filterRes.skippedDisabled) {
        return reply.code(400).send({
          error: 'LLM provider is disabled. Configure an AI provider in Settings first.',
          disabled: true,
        });
      }
      const slotsCreated = await rebuildChannelSchedule(db, ch, { preserveCurrentSlot: true });
      return { ...filterRes, slotsCreated };
    },
  );

  // Per-channel Dayparts
  app.post<{
    Params: { id: string };
    Body: {
      name: string;
      start_time: string;
      end_time: string;
      min_duration_sec?: number;
      max_duration_sec?: number;
      min_vote_ratio?: number;
    };
  }>('/api/channels/:id/dayparts', async (req, reply) => {
    const channelId = Number(req.params.id);
    const b = req.body;
    if (!b?.name?.trim() || !b?.start_time || !b?.end_time) {
      return reply.code(400).send({ error: 'name, start_time, and end_time are required' });
    }
    const info = db
      .prepare(
        `INSERT INTO dayparts (tv_channel_id, name, start_time, end_time, min_duration_sec, max_duration_sec, min_vote_ratio)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        channelId,
        b.name.trim(),
        b.start_time,
        b.end_time,
        Number(b.min_duration_sec ?? 0),
        Number(b.max_duration_sec ?? 0),
        Number(b.min_vote_ratio ?? 0),
      );
    const created = db.prepare('SELECT * FROM dayparts WHERE id = ?').get(info.lastInsertRowid);
    return reply.code(201).send(created);
  });

  app.delete<{ Params: { id: string } }>('/api/dayparts/:id', async (req) => {
    db.prepare('DELETE FROM dayparts WHERE id = ?').run(Number(req.params.id));
    return { deleted: true };
  });

  // Schedule & Manual Rebuild EPG
  app.post<{ Body?: { preserveCurrentSlot?: boolean } }>('/api/schedule/rebuild', async (req) => {
    const res = await rebuildAllSchedules(db, {
      preserveCurrentSlot: Boolean(req.body?.preserveCurrentSlot),
    });
    return res;
  });

  app.get<{ Params: { channelId: string } }>('/api/schedule/:channelId', async (req) => {
    const channelId = Number(req.params.channelId);
    const slots = db
      .prepare(
        `SELECT * FROM schedule_slots
         WHERE tv_channel_id = ?
         ORDER BY start_time ASC LIMIT 100`,
      )
      .all(channelId);
    return slots;
  });

  // Lightweight JSON EPG Guide for the built-in /watch Surf Player
  app.get('/api/epg/guide', async () => {
    const now = new Date();
    const nowIso = toSqliteIso(now);
    const channels = db
      .prepare('SELECT * FROM tv_channels WHERE enabled = 1 ORDER BY channel_number ASC')
      .all() as TvChannelRow[];

    type GuideSlotRow = ScheduleSlotRow & {
      creator_name: string | null;
      source_id: number | null;
    };

    const currentStmt = db.prepare(
      `SELECT s.*, ys.name AS creator_name, ys.id AS source_id
       FROM schedule_slots s
       LEFT JOIN videos v ON s.item_type = 'youtube' AND v.yt_video_id = s.external_id
       LEFT JOIN youtube_sources ys ON ys.id = v.youtube_source_id
       WHERE s.tv_channel_id = ? AND s.start_time <= ? AND s.end_time > ?
       ORDER BY s.start_time DESC LIMIT 1`,
    );

    const upcomingStmt = db.prepare(
      `SELECT s.*, ys.name AS creator_name, ys.id AS source_id
       FROM schedule_slots s
       LEFT JOIN videos v ON s.item_type = 'youtube' AND v.yt_video_id = s.external_id
       LEFT JOIN youtube_sources ys ON ys.id = v.youtube_source_id
       WHERE s.tv_channel_id = ? AND s.start_time >= ?
       ORDER BY s.start_time ASC LIMIT 4`,
    );

    const formatGuideSlot = (row: GuideSlotRow) => {
      const { creator_name, source_id, ...slot } = row;
      return {
        ...slot,
        creatorName: slot.item_type === 'youtube' ? (creator_name ?? null) : null,
        sourceId: slot.item_type === 'youtube' ? (source_id ?? null) : null,
      };
    };

    return {
      now: now.toISOString(),
      channels: channels.map((ch) => {
        const rawCurrent = currentStmt.get(ch.id, nowIso, nowIso) as GuideSlotRow | undefined;
        const currentSlot = rawCurrent ? formatGuideSlot(rawCurrent) : null;
        const upcomingSlots = (
          upcomingStmt.all(ch.id, currentSlot ? currentSlot.end_time : nowIso) as GuideSlotRow[]
        ).map(formatGuideSlot);
        const nextSlot = upcomingSlots[0] ?? null;
        const logoUrl = ch.logo_url?.trim() || `/art/channel/${ch.id}.png`;
        return {
          channel: ch,
          logoUrl,
          streamUrl: `/stream/${ch.id}`,
          currentSlot,
          nextSlot,
          upcomingSlots,
        };
      }),
    };
  });

  // Pre-warm adjacent channels (Ch-1 & Ch+1) for fast zapping
  app.post<{ Params: { channelId: string } }>('/api/stream/:channelId/prewarm', async (req) => {
    const channelId = Number(req.params.channelId);
    if (!Number.isInteger(channelId) || channelId <= 0) {
      return { ok: false, warmed: [] };
    }
    const warmed = await streamer.prewarmAdjacentChannels(channelId);
    return { ok: true, warmed };
  });

  // Jellyfin helper endpoints for Settings & Post-Prime-Time Picker
  app.post<{ Body: { url?: string; apiKey?: string } }>('/api/jellyfin/test', async (req) => {
    const settings = getSettings(db);
    const url = req.body?.url ?? settings.jellyfin_url;
    const apiKey = req.body?.apiKey ?? settings.jellyfin_api_key;
    return await testJellyfinConnection(url, apiKey);
  });

  app.get('/api/jellyfin/libraries', async () => listJellyfinLibraries(db));

  app.get<{ Querystring: { libraryId?: string } }>('/api/jellyfin/genres', async (req) =>
    listJellyfinGenres(db, req.query.libraryId),
  );

  app.get('/api/jellyfin/playlists', async () => listJellyfinPlaylists(db));

  // Plex helper endpoints for Settings & Post-Prime-Time Picker
  app.post<{ Body: { url?: string; token?: string } }>('/api/plex/test', async (req) => {
    const settings = getSettings(db);
    const url = req.body?.url ?? settings.plex_url;
    const token = req.body?.token ?? settings.plex_token;
    return await testPlexConnection(url, token);
  });

  app.get('/api/plex/libraries', async () => listPlexLibraries(db));

  app.get<{ Querystring: { libraryId?: string } }>('/api/plex/genres', async (req) =>
    listPlexGenres(db, req.query.libraryId),
  );

  app.get('/api/plex/playlists', async () => listPlexPlaylists(db));

  // Paseo daemon connectivity check (when using Paseo subscription-backed LLM provider)
  app.post<{ Body: { host?: string; password?: string } }>('/api/llm/paseo/test', async (req) => {
    const settings = getSettings(db);
    const host = req.body?.host ?? settings.llm_base_url;
    const password = req.body?.password ?? settings.llm_api_key;
    return await testPaseoConnection(host, password);
  });

  // --- Phase 2: Director's Acquisitions Desk (Sonarr + Radarr + Copyarr) ---

  app.post<{ Body?: { url?: string; apiKey?: string } }>('/api/sonarr/test', async (req) => {
    const settings = getSettings(db);
    const url = req.body?.url ?? settings.sonarr_url;
    const apiKey = req.body?.apiKey ?? settings.sonarr_api_key;
    return await testArrConnection(url, apiKey);
  });

  app.get('/api/sonarr/indexers', async () => {
    const settings = getSettings(db);
    if (!settings.sonarr_url || !settings.sonarr_api_key) return [];
    try {
      return await listArrIndexers(settings.sonarr_url, settings.sonarr_api_key);
    } catch {
      return [];
    }
  });

  app.get('/api/sonarr/profiles', async () => {
    const settings = getSettings(db);
    if (!settings.sonarr_url || !settings.sonarr_api_key) return [];
    try {
      return await listArrQualityProfiles(settings.sonarr_url, settings.sonarr_api_key);
    } catch {
      return [];
    }
  });

  app.post<{ Body?: { url?: string; apiKey?: string } }>('/api/radarr/test', async (req) => {
    const settings = getSettings(db);
    const url = req.body?.url ?? settings.radarr_url;
    const apiKey = req.body?.apiKey ?? settings.radarr_api_key;
    return await testArrConnection(url, apiKey);
  });

  app.get('/api/radarr/indexers', async () => {
    const settings = getSettings(db);
    if (!settings.radarr_url || !settings.radarr_api_key) return [];
    try {
      return await listArrIndexers(settings.radarr_url, settings.radarr_api_key);
    } catch {
      return [];
    }
  });

  app.get('/api/radarr/profiles', async () => {
    const settings = getSettings(db);
    if (!settings.radarr_url || !settings.radarr_api_key) return [];
    try {
      return await listArrQualityProfiles(settings.radarr_url, settings.radarr_api_key);
    } catch {
      return [];
    }
  });

  app.post<{ Body?: { url?: string } }>('/api/copyarr/test', async (req) => {
    const settings = getSettings(db);
    const url = req.body?.url ?? settings.copyarr_url;
    return await getCopyarrStatus(url);
  });

  app.get('/api/acquisitions', async () => {
    return await getAcquisitionsOverview(db);
  });

  app.post<{ Body?: { mode?: 'both' | 'tv' | 'movies'; customPrompt?: string } }>(
    '/api/acquisitions/scout',
    async (req, reply) => {
      const res = await scoutAcquisitionsWithDirector(db, {
        mode: req.body?.mode,
        customPrompt: req.body?.customPrompt,
      });
      if (!res.ok) return reply.code(400).send(res);
      return res;
    },
  );

  app.post<{
    Body?: {
      mediaKind?: 'tv_season' | 'movie';
      query?: string;
      seasonNumber?: number;
      channelId?: number | null;
    };
  }>('/api/acquisitions/manual', async (req, reply) => {
    const mediaKind = req.body?.mediaKind === 'movie' ? 'movie' : 'tv_season';
    const res = await addManualAcquisitionPlan(db, {
      mediaKind,
      query: req.body?.query ?? '',
      seasonNumber: req.body?.seasonNumber,
      channelId: req.body?.channelId,
    });
    if (!res.ok) return reply.code(400).send(res);
    return reply.code(201).send(res);
  });

  app.post('/api/acquisitions/tick', async () => {
    return await advanceAcquisitionsPipeline(db);
  });

  app.post<{ Params: { id: string } }>('/api/acquisitions/:id/preview-public', async (req, reply) => {
    const id = Number(req.params.id);
    const res = await previewPublicReleaseForAcquisition(db, id);
    if (!res.ok) return reply.code(400).send(res);
    return res;
  });

  app.post<{ Params: { id: string } }>('/api/acquisitions/:id/grab', async (req, reply) => {
    const id = Number(req.params.id);
    const res = await grabPlannedAcquisition(db, id);
    if (!res.ok) return reply.code(400).send(res);
    return res;
  });

  app.delete<{ Params: { id: string } }>('/api/acquisitions/:id', async (req) => {
    const id = Number(req.params.id);
    db.prepare('DELETE FROM acquisitions WHERE id = ?').run(id);
    return { deleted: true };
  });
}
