import { randomUUID } from 'node:crypto';
import type {
  ChannelTempo,
  DB,
  DirectorDraftKind,
  DirectorDraftRow,
  PollPriority,
  TvChannelRow,
  YoutubeSourceRow,
  YoutubeSourceType,
} from '../db/index.js';
import { callLlmJson } from './llm.js';
import { rebuildAllSchedules, rebuildChannelSchedule, type RebuildResult } from './scheduler.js';
import { getSettings, updateSettings } from './settings.js';
import { rewritePendingTitles } from './titleRewriter.js';
import { evaluatePendingChannelFilters, type TopicFilterResult } from './topicFilter.js';
import {
  buildRssUrl,
  fetchChannelPlaylists,
  fetchRecentRssTitles,
  makePlaylistSourceKey,
  pollSource,
  searchYoutubeChannels,
  searchYoutubeVideos,
  sleepJitter,
  upsertSources,
  type ParsedChannelInput,
  type YoutubeChannelPlaylist,
} from './youtube.js';
import { isTimeInRange, localMinutesOfDay } from '../utils/time.js';

export interface EnrichedSubscription {
  source_id: number;
  name: string;
  uploads_per_month: number;
  avg_duration_sec: number;
  is_dormant: boolean;
  last_5_titles: string[];
}

export interface EnrichmentSummary {
  subscriptions: EnrichedSubscription[];
  totalEnabled: number;
  polledCount: number;
}

export interface DirectorProposedChannel {
  channel_number: number;
  name: string;
  vibe: string;
  rewrite_titles: boolean;
  loop_pool: boolean;
  repeat_cooldown_hours: number;
  broadcast_start_hour: string | null;
  broadcast_end_hour: string | null;
  source_ids: number[];
  rationale: string;
  show_bible?: string | null;
  channel_tempo?: ChannelTempo;
  max_video_age_hours?: number | null;
  expires_at?: string | null;
  scout_topic?: string | null;
  overnight_scout_enabled?: boolean;
}

export interface DirectorProposal {
  director_memo: string;
  channels: DirectorProposedChannel[];
}

export interface ScoutedSourceSample {
  yt_video_id: string;
  title: string;
  decision: 'allow' | 'reject';
  reason: string | null;
}

export interface ScoutedProposedSource {
  yt_channel_id: string;
  channel_id: string;
  name: string;
  rss_url: string;
  source_type: YoutubeSourceType;
  playlist_id: string | null;
  playlist_title: string | null;
  rationale: string;
  selected: boolean;
  sample_titles: ScoutedSourceSample[];
}

export interface ScoutedChannelProposal {
  target_channel_id?: number | null;
  channel_number: number;
  name: string;
  vibe: string;
  channel_tempo: ChannelTempo;
  show_bible: string;
  max_video_age_hours: number | null;
  expires_at: string | null;
  scout_topic: string;
  overnight_scout_enabled: boolean;
  rewrite_titles: boolean;
  loop_pool: boolean;
  repeat_cooldown_hours: number;
  broadcast_start_hour: string | null;
  broadcast_end_hour: string | null;
  sources: ScoutedProposedSource[];
}

export interface ScoutDraftPayload {
  director_memo: string;
  channel: ScoutedChannelProposal;
}

export type ScoutJobStatus = 'queued' | 'planning' | 'crawling' | 'curating' | 'completed' | 'failed';

export interface ScoutJobState {
  jobId: string;
  topic: string;
  tempoHint: 'auto' | 'evergreen' | 'news_desk';
  status: ScoutJobStatus;
  step: string;
  progressPct: number;
  draftId: number | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DirectorDraftView {
  id: number;
  kind: DirectorDraftKind;
  status: 'pending' | 'applied' | 'discarded';
  director_memo: string;
  channels: DirectorProposedChannel[];
  scout?: ScoutDraftPayload;
  created_at: string;
  applied_at: string | null;
}

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function buildDirectorSystemPrompt(
  targetYoutubeChannels: number,
  reservedNumbers: number[],
): string {
  const minTarget = Math.max(6, targetYoutubeChannels - 3);
  const maxTarget = Math.min(50, targetYoutubeChannels + 3);
  const reservedNote =
    reservedNumbers.length > 0
      ? `\n6. Reserved channel numbers already used by 24/7 Plex/Jellyfin/Live channels (DO NOT reuse these numbers): [${reservedNumbers.join(', ')}].`
      : '';

  return `You are a seasoned 1990s cable television program director designing a crisp, watchable linear TV dial from a viewer's YouTube subscriptions.

Programming Philosophy & Rules:
1. Sort by ENERGY, PACING, and MOOD — NOT just generic topic buckets. For example, split glossy/fast-paced tech entertainment from slower workbench/deep-dive hardware, AI/coding, or retro computing channels when airtime supports it.
2. Aim for ${minTarget}–${maxTarget} cohesive YouTube networks (target ~${targetYoutubeChannels}) so the dial feels like a full classic cable lineup with rich channel-surfing variety. Give each network a tight, distinct identity (typically 5–14 creators per channel when subscription count allows) rather than huge catch-all buckets.
3. Explicit viewer rules you MUST follow:
   - Include a dedicated **Comedy** channel (when comedy/humor subs exist) with "loop_pool": true and "repeat_cooldown_hours" between 48 and 72 so a smaller backlog cycles cleanly without back-to-back repeats.
   - Do **NOT** create an MTV2 or music-video-only channel.
   - Include a dedicated **Talkshow** channel for long-form podcasts/VODs (e.g. WAN Show, multi-hour discussions), even if it only has 1–3 contributors, configured with "loop_pool": false and an evening/late-night broadcast window ("broadcast_start_hour": "20:00", "broadcast_end_hour": "02:00").
   - Route ONLY truly dormant subscriptions ("is_dormant": true) or uncategorizable oddballs to a fallback channel (Channel 999, e.g. "Public Access"). Do NOT dump dozens of active creators into Channel 999 — give active themes their own dedicated cable networks.
4. Set "rewrite_titles": true ONLY for channels with clickbaity/sensational YouTube titles (e.g. fast tech, gaming hype, viral commentary), and false for calm/documentary/workbench/comedy/talkshow channels where original titles are already clean.
5. Assign every provided "source_id" to at least one channel, and ONLY use "source_id" integers from the provided list.${reservedNote}

Output STRICT valid JSON matching this exact schema (no markdown, no extra commentary):
{
  "director_memo": "Short 2-4 sentence pitch in a witty 1990s cable-exec voice",
  "channels": [
    {
      "channel_number": 1,
      "name": "Channel Name",
      "vibe": "Short energy/pacing description",
      "rewrite_titles": true,
      "loop_pool": true,
      "repeat_cooldown_hours": 24,
      "broadcast_start_hour": null,
      "broadcast_end_hour": null,
      "source_ids": [1, 2, 3],
      "rationale": "One-sentence programming rationale"
    }
  ]
}`;
}

/**
 * Collect lightweight context per enabled subscription from SQLite:
 * source_id, name, uploads_per_month, avg_duration_sec, is_dormant, and last_5_titles.
 */
export function enrichSubscriptions(db: DB): EnrichmentSummary {
  const sources = db
    .prepare('SELECT * FROM youtube_sources WHERE enabled = 1 ORDER BY name COLLATE NOCASE ASC')
    .all() as YoutubeSourceRow[];

  const titleStmt = db.prepare(
    `SELECT title FROM videos
     WHERE youtube_source_id = ?
     ORDER BY published_at DESC
     LIMIT 5`,
  );

  let polledCount = 0;
  const subscriptions: EnrichedSubscription[] = sources.map((s) => {
    const titles = (titleStmt.all(s.id) as Array<{ title: string }>).map((r) => r.title);
    if (s.last_polled_at || titles.length > 0) polledCount++;
    return {
      source_id: s.id,
      name: s.name,
      uploads_per_month: Number(s.uploads_per_month ?? 0),
      avg_duration_sec: Number(s.avg_duration_sec ?? 0),
      is_dormant: Boolean(s.is_dormant),
      last_5_titles: titles,
    };
  });

  return {
    subscriptions,
    totalEnabled: sources.length,
    polledCount,
  };
}

function normalizeHHMM(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return HHMM_RE.test(trimmed) ? trimmed : null;
}

/**
 * Validate and sanitize LLM-proposed (or user-edited) channels before persisting or applying.
 */
export function sanitizeChannels(
  rawChannels: unknown,
  validSourceIds: Set<number>,
): DirectorProposedChannel[] {
  if (!Array.isArray(rawChannels)) {
    throw new Error('Director proposal is missing a valid channels array.');
  }

  const usedNumbers = new Set<number>();
  const sanitized: DirectorProposedChannel[] = [];
  let nextFallbackNum = 101;

  for (const item of rawChannels) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;

    const name = typeof rec.name === 'string' ? rec.name.trim().slice(0, 80) : '';
    if (!name) continue;

    let chNum = Number(rec.channel_number);
    if (!Number.isInteger(chNum) || chNum <= 0 || usedNumbers.has(chNum)) {
      while (usedNumbers.has(nextFallbackNum)) nextFallbackNum++;
      chNum = nextFallbackNum++;
    }
    usedNumbers.add(chNum);

    const rawSources = Array.isArray(rec.source_ids) ? rec.source_ids : [];
    const seenSrc = new Set<number>();
    const source_ids: number[] = [];
    for (const sid of rawSources) {
      const n = Number(sid);
      if (Number.isInteger(n) && validSourceIds.has(n) && !seenSrc.has(n)) {
        seenSrc.add(n);
        source_ids.push(n);
      }
    }

    const startH = normalizeHHMM(rec.broadcast_start_hour);
    const endH = normalizeHHMM(rec.broadcast_end_hour);
    const hasValidWindow = Boolean(startH && endH && startH !== endH);

    const rawCooldown = Number(rec.repeat_cooldown_hours);
    const repeat_cooldown_hours =
      Number.isFinite(rawCooldown) && rawCooldown >= 0 ? Math.round(rawCooldown) : 24;

    const rawAge = Number(rec.max_video_age_hours);
    const max_video_age_hours =
      rec.max_video_age_hours === null || rec.max_video_age_hours === undefined || rec.max_video_age_hours === ''
        ? undefined
        : Number.isFinite(rawAge) && rawAge > 0
          ? Math.round(rawAge)
          : null;

    sanitized.push({
      channel_number: chNum,
      name,
      vibe: typeof rec.vibe === 'string' ? rec.vibe.trim().slice(0, 160) : '',
      rewrite_titles: Boolean(rec.rewrite_titles),
      loop_pool: rec.loop_pool === false ? false : true,
      repeat_cooldown_hours,
      broadcast_start_hour: hasValidWindow ? startH : null,
      broadcast_end_hour: hasValidWindow ? endH : null,
      source_ids,
      rationale: typeof rec.rationale === 'string' ? rec.rationale.trim().slice(0, 240) : '',
      ...(rec.show_bible !== undefined
        ? { show_bible: typeof rec.show_bible === 'string' ? rec.show_bible.trim().slice(0, 800) || null : null }
        : {}),
      ...(rec.channel_tempo !== undefined
        ? { channel_tempo: rec.channel_tempo === 'news_desk' ? 'news_desk' : 'evergreen' }
        : {}),
      ...(max_video_age_hours !== undefined ? { max_video_age_hours } : {}),
      ...(rec.expires_at !== undefined ? { expires_at: normalizeIsoDateTime(rec.expires_at) } : {}),
      ...(rec.scout_topic !== undefined
        ? { scout_topic: typeof rec.scout_topic === 'string' ? rec.scout_topic.trim().slice(0, 200) || null : null }
        : {}),
      ...(rec.overnight_scout_enabled !== undefined
        ? { overnight_scout_enabled: Boolean(rec.overnight_scout_enabled) }
        : {}),
    });
  }

  if (sanitized.length === 0) {
    throw new Error('Director proposal contained no valid channels.');
  }

  return sanitized.sort((a, b) => a.channel_number - b.channel_number);
}

function normalizeIsoDateTime(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const d = new Date(trimmed);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function toDraftView(row: DirectorDraftRow): DirectorDraftView {
  if (row.kind === 'scout_channel') {
    let scout: ScoutDraftPayload | undefined;
    try {
      const parsed = JSON.parse(row.proposal_json) as ScoutDraftPayload;
      if (parsed && typeof parsed === 'object' && parsed.channel) {
        scout = parsed;
      }
    } catch {
      scout = undefined;
    }
    return {
      id: row.id,
      kind: row.kind,
      status: row.status,
      director_memo: row.director_memo,
      channels: [],
      scout,
      created_at: row.created_at,
      applied_at: row.applied_at,
    };
  }

  let channels: DirectorProposedChannel[] = [];
  try {
    const parsed = JSON.parse(row.proposal_json) as { channels?: DirectorProposedChannel[] } | DirectorProposedChannel[];
    channels = Array.isArray(parsed) ? parsed : (parsed.channels ?? []);
  } catch {
    channels = [];
  }
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    director_memo: row.director_memo,
    channels,
    created_at: row.created_at,
    applied_at: row.applied_at,
  };
}

/**
 * Run subscription enrichment + AI TV Director LLM call and save as a pending draft.
 * NEVER modifies live tv_channels or channel_source_map.
 */
export async function proposeInitialLineup(
  db: DB,
  options: { fetchFn?: typeof fetch; timeoutMs?: number; targetChannels?: number } = {},
): Promise<
  | { ok: true; draft: DirectorDraftView; enrichment: { totalEnabled: number; polledCount: number } }
  | { ok: false; error: string; disabled?: boolean }
> {
  const enrichment = enrichSubscriptions(db);
  if (enrichment.totalEnabled === 0) {
    return {
      ok: false,
      error: 'Import at least one YouTube subscription before asking the TV Director for a lineup.',
    };
  }

  // Reserve existing 24/7 Plex, Jellyfin, and Live YouTube channel numbers
  const nonYoutubeRows = db
    .prepare("SELECT channel_number FROM tv_channels WHERE channel_mode IS NOT NULL AND channel_mode != 'youtube' ORDER BY channel_number ASC")
    .all() as Array<{ channel_number: number }>;
  const reservedNumbers = nonYoutubeRows.map((r) => r.channel_number);

  const smartDefault =
    enrichment.totalEnabled >= 150 ? 35 : enrichment.totalEnabled >= 80 ? 24 : 14;
  const requestedTotal =
    options.targetChannels !== undefined && Number.isFinite(Number(options.targetChannels))
      ? Math.max(8, Math.min(50, Math.round(Number(options.targetChannels))))
      : smartDefault;
  const targetYoutubeChannels = Math.max(8, requestedTotal - reservedNumbers.length);

  // Compact representation for large libraries (>100 subs) so the Director responds quickly
  const maxTitlesPerSub = enrichment.totalEnabled > 100 ? 3 : 5;
  const compactSubs = enrichment.subscriptions.map((s) => ({
    id: s.source_id,
    name: s.name,
    up_mo: s.uploads_per_month,
    avg_s: s.avg_duration_sec,
    dormant: s.is_dormant,
    titles: s.last_5_titles.slice(0, maxTitlesPerSub).map((t) => t.slice(0, 90)),
  }));
  const userPrompt = `Here are the viewer's ${enrichment.totalEnabled} enabled YouTube subscriptions (${enrichment.polledCount} have been polled for recent videos so far). Each object has "id" (use as source_id), "name", "up_mo" (uploads/month), "avg_s" (avg duration sec), "dormant", and recent "titles". Design a ~${targetYoutubeChannels}-channel cable TV lineup as strict JSON:\n\n${JSON.stringify(compactSubs)}`;

  const llmRes = await callLlmJson<Record<string, unknown>>(
    db,
    {
      systemPrompt: buildDirectorSystemPrompt(targetYoutubeChannels, reservedNumbers),
      userPrompt,
      maxTokens: 16384,
      timeoutMs: options.timeoutMs ?? 90_000,
      temperature: 0.4,
    },
    options.fetchFn ?? fetch,
  );

  if (!llmRes.ok) {
    return { ok: false, error: llmRes.error, disabled: llmRes.disabled };
  }

  const validSourceIds = new Set(enrichment.subscriptions.map((s) => s.source_id));
  let channels: DirectorProposedChannel[];
  try {
    channels = sanitizeChannels(llmRes.data?.channels, validSourceIds);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Invalid Director JSON' };
  }

  const directorMemo =
    typeof llmRes.data?.director_memo === 'string'
      ? llmRes.data.director_memo.trim().slice(0, 1000)
      : 'Fresh cable dial ready for your review.';

  const proposalPayload: DirectorProposal = {
    director_memo: directorMemo,
    channels,
  };

  const info = db
    .prepare(
      `INSERT INTO director_drafts (kind, status, director_memo, proposal_json)
       VALUES ('initial_lineup', 'pending', ?, ?)`,
    )
    .run(directorMemo, JSON.stringify(proposalPayload));

  const row = db.prepare('SELECT * FROM director_drafts WHERE id = ?').get(info.lastInsertRowid) as DirectorDraftRow;
  return {
    ok: true,
    draft: toDraftView(row),
    enrichment: {
      totalEnabled: enrichment.totalEnabled,
      polledCount: enrichment.polledCount,
    },
  };
}

/**
 * List recent Director drafts (newest first).
 */
export function listDirectorDrafts(db: DB, limit = 20): DirectorDraftView[] {
  const rows = db
    .prepare('SELECT * FROM director_drafts ORDER BY created_at DESC, id DESC LIMIT ?')
    .all(limit) as DirectorDraftRow[];
  return rows.map(toDraftView);
}

/**
 * Explicitly apply a pending Director draft (with optional user edits) to live tv_channels
 * and channel_source_map, mark draft applied, and rebuild the 24h EPG schedule.
 */
export async function applyDirectorDraft(
  db: DB,
  draftId: number,
  editedChannels?: unknown,
): Promise<{ draft: DirectorDraftView; schedule: RebuildResult }> {
  const row = db.prepare('SELECT * FROM director_drafts WHERE id = ?').get(draftId) as
    | DirectorDraftRow
    | undefined;
  if (!row) {
    throw new Error('Director draft not found.');
  }
  if (row.kind === 'scout_channel') {
    throw new Error('Use applyScoutChannelDraft for scout_channel drafts.');
  }

  const stored = toDraftView(row);
  const validIds = new Set(
    (db.prepare('SELECT id FROM youtube_sources').all() as Array<{ id: number }>).map((r) => r.id),
  );
  const finalChannels = sanitizeChannels(editedChannels ?? stored.channels, validIds);

  const tx = db.transaction(() => {
    const existingRows = db
      .prepare('SELECT * FROM tv_channels')
      .all() as TvChannelRow[];

    // Preserve non-YouTube 24/7 channels (Plex/Jellyfin/Live) untouched during Director apply
    const preservedNonYoutube = existingRows.filter(
      (r) => r.channel_mode && r.channel_mode !== 'youtube',
    );
    const reservedNumbers = new Set(preservedNonYoutube.map((r) => r.channel_number));

    // Shift any proposed YouTube channel that collides with a preserved non-YouTube channel number
    const usedNumbers = new Set<number>([...reservedNumbers]);
    for (const ch of finalChannels) {
      if (usedNumbers.has(ch.channel_number)) {
        let nextNum = ch.channel_number + 1;
        while (usedNumbers.has(nextNum)) nextNum++;
        ch.channel_number = nextNum;
      }
      usedNumbers.add(ch.channel_number);
    }

    const existingYoutubeRows = existingRows.filter(
      (r) => !r.channel_mode || r.channel_mode === 'youtube',
    );
    const existingByNumber = new Map(existingYoutubeRows.map((r) => [r.channel_number, r]));
    const retainedNumbers = new Set(finalChannels.map((c) => c.channel_number));

    const updateCh = db.prepare(
      `UPDATE tv_channels
       SET name = ?, rewrite_titles = ?, loop_pool = ?, repeat_cooldown_hours = ?,
           broadcast_start_hour = ?, broadcast_end_hour = ?, enabled = 1, channel_mode = 'youtube',
           show_bible = ?, channel_tempo = ?, max_video_age_hours = ?, expires_at = ?,
           scout_topic = ?, overnight_scout_enabled = ?
       WHERE id = ?`,
    );
    const insertCh = db.prepare(
      `INSERT INTO tv_channels
        (channel_number, name, rewrite_titles, loop_pool, repeat_cooldown_hours, broadcast_start_hour, broadcast_end_hour, enabled, channel_mode, show_bible, channel_tempo, max_video_age_hours, expires_at, scout_topic, overnight_scout_enabled)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'youtube', ?, ?, ?, ?, ?, ?)`,
    );
    const clearMap = db.prepare('DELETE FROM channel_source_map WHERE tv_channel_id = ?');
    const insertMap = db.prepare(
      'INSERT OR IGNORE INTO channel_source_map (tv_channel_id, youtube_source_id) VALUES (?, ?)',
    );

    // Upsert in place by channel_number so retained channels keep their id, dayparts,
    // post-prime-time settings, Show Bible / tempo metadata, and tune_events history intact.
    for (const ch of finalChannels) {
      let tvChannelId: number;
      const existing = existingByNumber.get(ch.channel_number);
      if (existing) {
        updateCh.run(
          ch.name,
          ch.rewrite_titles ? 1 : 0,
          ch.loop_pool ? 1 : 0,
          ch.repeat_cooldown_hours,
          ch.broadcast_start_hour,
          ch.broadcast_end_hour,
          ch.show_bible !== undefined ? ch.show_bible : existing.show_bible,
          ch.channel_tempo !== undefined ? ch.channel_tempo : (existing.channel_tempo || 'evergreen'),
          ch.max_video_age_hours !== undefined ? ch.max_video_age_hours : existing.max_video_age_hours,
          ch.expires_at !== undefined ? ch.expires_at : existing.expires_at,
          ch.scout_topic !== undefined ? ch.scout_topic : existing.scout_topic,
          ch.overnight_scout_enabled !== undefined
            ? (ch.overnight_scout_enabled ? 1 : 0)
            : existing.overnight_scout_enabled,
          existing.id,
        );
        tvChannelId = existing.id;
      } else {
        const chInfo = insertCh.run(
          ch.channel_number,
          ch.name,
          ch.rewrite_titles ? 1 : 0,
          ch.loop_pool ? 1 : 0,
          ch.repeat_cooldown_hours,
          ch.broadcast_start_hour,
          ch.broadcast_end_hour,
          ch.show_bible ?? null,
          ch.channel_tempo ?? 'evergreen',
          ch.max_video_age_hours ?? null,
          ch.expires_at ?? null,
          ch.scout_topic ?? null,
          ch.overnight_scout_enabled ? 1 : 0,
        );
        tvChannelId = Number(chInfo.lastInsertRowid);
      }

      clearMap.run(tvChannelId);
      for (const sid of ch.source_ids) {
        insertMap.run(tvChannelId, sid);
      }
    }

    // Remove only YouTube channels whose channel_number is no longer in the approved lineup
    const deleteCh = db.prepare('DELETE FROM tv_channels WHERE id = ?');
    for (const existing of existingYoutubeRows) {
      if (!retainedNumbers.has(existing.channel_number)) {
        deleteCh.run(existing.id);
      }
    }

    const updatedPayload: DirectorProposal = {
      director_memo: row.director_memo,
      channels: finalChannels,
    };
    db.prepare(
      `UPDATE director_drafts
       SET status = 'applied', proposal_json = ?, applied_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
    ).run(JSON.stringify(updatedPayload), draftId);
  });
  tx();

  const schedule = await rebuildAllSchedules(db);
  const updatedRow = db.prepare('SELECT * FROM director_drafts WHERE id = ?').get(draftId) as DirectorDraftRow;
  return { draft: toDraftView(updatedRow), schedule };
}

/**
 * Mark a Director draft as discarded without modifying live channels.
 */
export function discardDirectorDraft(db: DB, draftId: number): DirectorDraftView {
  const existing = db.prepare('SELECT * FROM director_drafts WHERE id = ?').get(draftId) as
    | DirectorDraftRow
    | undefined;
  if (!existing) {
    throw new Error('Director draft not found.');
  }
  db.prepare("UPDATE director_drafts SET status = 'discarded' WHERE id = ?").run(draftId);
  const updated = db.prepare('SELECT * FROM director_drafts WHERE id = ?').get(draftId) as DirectorDraftRow;
  return toDraftView(updated);
}

// ============================================================================
// Phase 1: AI Director "Scout a Channel" (Async, Draft-Only, Additive Apply)
// ============================================================================

const SCOUT_PLAN_SYSTEM_PROMPT = `You are a seasoned 1990s cable television program director launching a brand-new specialty TV channel from a viewer's topic pitch.

Tasks:
1. Choose channel tempo:
   - "evergreen" for timeless hobby/travel/documentary/deep-dive channels (e.g. motorcycle travels, retro tech, woodworking).
   - "news_desk" for time-sensitive live events, tournaments, or fast-moving news desks (e.g. Olympics, World Cup, Formula 1 weekend, daily tech news).
2. Write a crisp 1-2 sentence "show_bible" with explicit "Airs:" and "Cuts:" guidance so an automated editor knows exactly what fits vs. off-topic filler (like gear reviews, Q&A, unboxing, reaction streams).
3. Design 4-6 specific long-tail YouTube video search queries ("video_queries") and 1-2 channel search queries ("channel_queries"):
   - For "evergreen" topics, craft specific niche creator queries that find authentic enthusiasts/travelers rather than generic clickbait megachannels.
   - For "news_desk" topics, include official broadcasters, federations, and recency-oriented event highlight queries.
4. Pick a non-colliding "channel_number" (do NOT reuse any existing channel numbers).
5. For "news_desk" channels, set "max_video_age_hours" (typically 48 or 72) and optional "expires_at" ISO timestamp if the pitch refers to a dated event; for "evergreen", set both to null.

Output STRICT valid JSON only:
{
  "director_memo": "Short 2-3 sentence pitch in 90s cable-exec voice",
  "channel_number": 36,
  "name": "Channel Name",
  "vibe": "Short energy/pacing summary",
  "channel_tempo": "evergreen" | "news_desk",
  "show_bible": "Airs: ... Cuts: ...",
  "max_video_age_hours": null,
  "expires_at": null,
  "rewrite_titles": false,
  "loop_pool": true,
  "repeat_cooldown_hours": 24,
  "broadcast_start_hour": null,
  "broadcast_end_hour": null,
  "video_queries": ["query 1", "query 2", "query 3", "query 4"],
  "channel_queries": ["channel query 1"]
}`;

const SCOUT_CURATE_SYSTEM_PROMPT = `You are a television program director curating the final source roster for a new FlowTube channel against its Show Bible.

For each candidate YouTube creator, inspect their "sample_titles" and public "playlists":
1. Select the best 4-10 sources (or all strong matches if fewer exist). Drop candidates that don't truly fit the Show Bible.
2. For each selected creator, decide whether to subscribe to:
   - "source_type": "channel" (when most uploads match the Show Bible)
   - OR "source_type": "playlist" with an exact "playlist_id" copied verbatim from that candidate's "playlists" array (when the creator uploads lots of off-topic filler like gear reviews/unboxing, and has a dedicated trip/series playlist that matches the Show Bible!).
3. For each selected source, provide "sample_preview" classifying their sampled video IDs ("allow" or "reject" + brief <=60 char reason) against the Show Bible.

ONLY use "channel_id" and "playlist_id" values provided in the candidates list. NEVER invent IDs.

Output STRICT valid JSON only:
{
  "director_memo": "Updated 2-3 sentence scouting memo noting any playlist surgery or standout creators",
  "selected_sources": [
    {
      "channel_id": "UC...",
      "source_type": "channel" | "playlist",
      "playlist_id": null | "PL...",
      "rationale": "One-sentence rationale",
      "sample_preview": [
        { "yt_video_id": "...", "decision": "allow" | "reject", "reason": "short reason" }
      ]
    }
  ]
}`;

const OVERNIGHT_SCOUT_SYSTEM_PROMPT = `You are a television program director performing a gentle overnight talent scout for an existing FlowTube channel.
Review the channel's Show Bible and the newly discovered candidate creators/titles. Select ONLY 1-3 genuinely strong new creators that clearly fit the Show Bible and add fresh variety. If none fit well, return an empty array.

Output STRICT valid JSON only:
{
  "director_memo": "1-2 sentence overnight scout note",
  "selected_sources": [
    {
      "channel_id": "UC...",
      "rationale": "One-sentence fit explanation",
      "sample_preview": [
        { "yt_video_id": "...", "decision": "allow" | "reject", "reason": "short reason" }
      ]
    }
  ]
}`;

interface CrawledCandidate {
  channelId: string;
  channelName: string;
  queryHits: number;
  searchVideos: Map<string, string>;
  sampledTitles: Array<{ ytVideoId: string; title: string }>;
  playlists: YoutubeChannelPlaylist[];
}

function suggestNextChannelNumber(existingNumbers: number[]): number {
  const used = new Set(existingNumbers);
  const regular = existingNumbers.filter((n) => n > 0 && n < 900);
  let candidate = regular.length > 0 ? Math.max(...regular) + 1 : 101;
  while (used.has(candidate)) candidate++;
  return candidate;
}

function resolveAvailableChannelNumber(requested: number, existingNumbers: number[]): number {
  const used = new Set(existingNumbers);
  if (Number.isInteger(requested) && requested > 0 && !used.has(requested)) {
    return requested;
  }
  return suggestNextChannelNumber(existingNumbers);
}

export async function scoutChannelNow(
  db: DB,
  params: {
    topic: string;
    tempoHint?: 'auto' | 'evergreen' | 'news_desk';
    now?: Date;
  },
  deps: {
    fetchFn?: typeof fetch;
    jitterMs?: [number, number];
    maxHttpRequests?: number;
    onProgress?: (patch: Partial<ScoutJobState>) => void;
  } = {},
): Promise<{ ok: true; draft: DirectorDraftView } | { ok: false; error: string; disabled?: boolean }> {
  const topic = params.topic.trim();
  if (!topic) {
    return { ok: false, error: 'Topic is required to scout a channel.' };
  }

  const tempoHint = params.tempoHint ?? 'auto';
  const now = params.now ?? new Date();
  const fetchFn = deps.fetchFn ?? fetch;
  const [jitterMin, jitterMax] = deps.jitterMs ?? [400, 800];
  const maxHttpRequests = Math.max(8, deps.maxHttpRequests ?? 30);

  const existingNumbers = (
    db.prepare('SELECT channel_number FROM tv_channels ORDER BY channel_number ASC').all() as Array<{
      channel_number: number;
    }>
  ).map((r) => r.channel_number);
  const suggestedChannelNumber = suggestNextChannelNumber(existingNumbers);

  // Step 1: Plan queries, Show Bible & Tempo (1 LLM call)
  deps.onProgress?.({
    status: 'planning',
    step: 'Designing Show Bible & search queries…',
    progressPct: 15,
  });

  const planRes = await callLlmJson<Record<string, unknown>>(
    db,
    {
      systemPrompt: SCOUT_PLAN_SYSTEM_PROMPT,
      userPrompt: JSON.stringify(
        {
          topic,
          tempo_hint: tempoHint,
          today_iso: now.toISOString(),
          existing_channel_numbers: existingNumbers,
          suggested_channel_number: suggestedChannelNumber,
        },
        null,
        2,
      ),
      maxTokens: 2048,
      timeoutMs: 35_000,
      temperature: 0.3,
    },
    fetchFn,
  );

  if (!planRes.ok) {
    return { ok: false, error: planRes.error, disabled: planRes.disabled };
  }

  const pData = planRes.data ?? {};
  const channelTempo: ChannelTempo =
    tempoHint === 'evergreen' || tempoHint === 'news_desk'
      ? tempoHint
      : pData.channel_tempo === 'news_desk'
        ? 'news_desk'
        : 'evergreen';

  const channelNumber = resolveAvailableChannelNumber(
    Number(pData.channel_number),
    existingNumbers,
  );
  const channelName =
    typeof pData.name === 'string' && pData.name.trim()
      ? pData.name.trim().slice(0, 80)
      : topic.slice(0, 80);
  const vibe = typeof pData.vibe === 'string' ? pData.vibe.trim().slice(0, 160) : '';
  const showBible =
    typeof pData.show_bible === 'string' && pData.show_bible.trim()
      ? pData.show_bible.trim().slice(0, 800)
      : `Airs: ${topic} episodes, journeys, and highlights. Cuts: unrelated clickbait, unboxing, Q&A.`;

  const rawMaxAge = Number(pData.max_video_age_hours);
  const maxVideoAgeHours =
    Number.isFinite(rawMaxAge) && rawMaxAge > 0
      ? Math.round(rawMaxAge)
      : channelTempo === 'news_desk'
        ? 72
        : null;
  const expiresAt = normalizeIsoDateTime(pData.expires_at);
  const startH = normalizeHHMM(pData.broadcast_start_hour);
  const endH = normalizeHHMM(pData.broadcast_end_hour);
  const hasWindow = Boolean(startH && endH && startH !== endH);
  const rawCooldown = Number(pData.repeat_cooldown_hours);
  const repeatCooldownHours =
    Number.isFinite(rawCooldown) && rawCooldown >= 0 ? Math.round(rawCooldown) : channelTempo === 'news_desk' ? 12 : 24;

  const videoQueries = (Array.isArray(pData.video_queries) ? pData.video_queries : [])
    .filter((q): q is string => typeof q === 'string' && q.trim().length > 0)
    .map((q) => q.trim())
    .slice(0, 6);
  if (videoQueries.length === 0) {
    videoQueries.push(topic, `${topic} adventure`, `${topic} documentary`, `${topic} highlights`);
  }

  const channelQueries = (Array.isArray(pData.channel_queries) ? pData.channel_queries : [])
    .filter((q): q is string => typeof q === 'string' && q.trim().length > 0)
    .map((q) => q.trim())
    .slice(0, 2);

  // Step 2: Crawl & Sample (strictly capped request budget with gentle jitter)
  deps.onProgress?.({
    status: 'crawling',
    step: `Scouting YouTube (${videoQueries.length} search queries)…`,
    progressPct: 35,
  });

  let requestsUsed = 0;
  const pace = async () => {
    if (requestsUsed > 0) {
      await sleepJitter(jitterMin, jitterMax);
    }
  };

  const candidates = new Map<string, CrawledCandidate>();
  const ensureCandidate = (channelId: string, channelNameHint: string): CrawledCandidate => {
    const existing = candidates.get(channelId);
    if (existing) {
      existing.queryHits += 1;
      if (existing.channelName === channelId && channelNameHint) {
        existing.channelName = channelNameHint;
      }
      return existing;
    }
    const created: CrawledCandidate = {
      channelId,
      channelName: channelNameHint || channelId,
      queryHits: 1,
      searchVideos: new Map(),
      sampledTitles: [],
      playlists: [],
    };
    candidates.set(channelId, created);
    return created;
  };

  for (const q of videoQueries) {
    if (requestsUsed >= maxHttpRequests) break;
    await pace();
    requestsUsed++;
    const hits = await searchYoutubeVideos(q, {
      maxResults: 10,
      recency: channelTempo === 'news_desk' ? 'week' : undefined,
      fetchFn,
    });
    for (const v of hits) {
      const cand = ensureCandidate(v.channelId, v.channelName);
      cand.searchVideos.set(v.ytVideoId, v.title);
    }
  }

  for (const q of channelQueries) {
    if (requestsUsed >= maxHttpRequests) break;
    await pace();
    requestsUsed++;
    const chHits = await searchYoutubeChannels(q, fetchFn);
    for (const ch of chHits) {
      ensureCandidate(ch.ytChannelId, ch.name);
    }
  }

  // Cap unique candidates to max 12 and sample top 8-10 via RSS + public playlists
  const topCandidates = [...candidates.values()]
    .sort((a, b) => b.queryHits * 2 + b.searchVideos.size - (a.queryHits * 2 + a.searchVideos.size))
    .slice(0, 12);

  if (topCandidates.length === 0) {
    return {
      ok: false,
      error: `No YouTube channels or videos were found for "${topic}". Try a broader or slightly different topic.`,
    };
  }

  const sampleLimit = Math.min(10, topCandidates.length);
  for (let i = 0; i < sampleLimit; i++) {
    if (requestsUsed >= maxHttpRequests) break;
    const cand = topCandidates[i];
    deps.onProgress?.({
      status: 'crawling',
      step: `Sampling creator ${i + 1}/${sampleLimit}: ${cand.channelName}…`,
      progressPct: 45 + Math.round(((i + 1) / sampleLimit) * 25),
    });

    await pace();
    requestsUsed++;
    const rss = await fetchRecentRssTitles(buildRssUrl(cand.channelId, 'channel'), 15, fetchFn);

    let playlists: YoutubeChannelPlaylist[] = [];
    if (requestsUsed < maxHttpRequests) {
      await pace();
      requestsUsed++;
      playlists = await fetchChannelPlaylists(cand.channelId, { maxPlaylists: 8, fetchFn });
    }
    cand.playlists = playlists;

    const mergedTitles = new Map<string, string>();
    for (const item of rss.items) {
      mergedTitles.set(item.ytVideoId, item.title);
    }
    for (const [vid, title] of cand.searchVideos.entries()) {
      if (!mergedTitles.has(vid)) mergedTitles.set(vid, title);
    }
    if (rss.feedTitle && cand.channelName === cand.channelId) {
      cand.channelName = rss.feedTitle;
    }
    cand.sampledTitles = [...mergedTitles.entries()].slice(0, 12).map(([ytVideoId, title]) => ({
      ytVideoId,
      title,
    }));
  }

  // Ensure remaining unsampled candidates (if any) still retain search titles
  for (const cand of topCandidates) {
    if (cand.sampledTitles.length === 0 && cand.searchVideos.size > 0) {
      cand.sampledTitles = [...cand.searchVideos.entries()]
        .slice(0, 10)
        .map(([ytVideoId, title]) => ({ ytVideoId, title }));
    }
  }

  const curatableCandidates = topCandidates.filter((c) => c.sampledTitles.length > 0);
  const candidatePool = curatableCandidates.length > 0 ? curatableCandidates : topCandidates;

  // Step 3: Curate sources (Channel vs Playlist) & preview Show Bible filter (1 batched LLM call)
  deps.onProgress?.({
    status: 'curating',
    step: `Curating ${candidatePool.length} candidates against Show Bible…`,
    progressPct: 80,
  });

  const curateInput = candidatePool.map((c) => ({
    channel_id: c.channelId,
    name: c.channelName,
    sample_titles: c.sampledTitles.slice(0, 10).map((t) => ({
      yt_video_id: t.ytVideoId,
      title: t.title.slice(0, 110),
    })),
    playlists: c.playlists.slice(0, 8).map((pl) => ({
      playlist_id: pl.playlistId,
      title: pl.title.slice(0, 100),
      video_count: pl.videoCount,
    })),
  }));

  const curateRes = await callLlmJson<Record<string, unknown>>(
    db,
    {
      systemPrompt: SCOUT_CURATE_SYSTEM_PROMPT,
      userPrompt: JSON.stringify(
        {
          topic,
          channel_name: channelName,
          channel_tempo: channelTempo,
          show_bible: showBible,
          candidates: curateInput,
        },
        null,
        2,
      ),
      maxTokens: 6144,
      timeoutMs: 45_000,
      temperature: 0.2,
    },
    fetchFn,
  );

  if (!curateRes.ok) {
    return { ok: false, error: curateRes.error, disabled: curateRes.disabled };
  }

  const cData = curateRes.data ?? {};
  const candidateById = new Map(candidatePool.map((c) => [c.channelId, c]));
  const rawSelected = Array.isArray(cData.selected_sources) ? cData.selected_sources : [];
  const proposedSources: ScoutedProposedSource[] = [];
  const seenSourceKeys = new Set<string>();

  for (const item of rawSelected) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const cid = typeof rec.channel_id === 'string' ? rec.channel_id.trim() : '';
    const cand = candidateById.get(cid);
    if (!cand) continue;

    const reqType = rec.source_type === 'playlist' ? 'playlist' : 'channel';
    const reqPlaylistId = typeof rec.playlist_id === 'string' ? rec.playlist_id.trim().replace(/^VL/, '') : '';
    const matchedPlaylist =
      reqType === 'playlist' && reqPlaylistId
        ? cand.playlists.find((pl) => pl.playlistId === reqPlaylistId) ?? null
        : null;

    const sourceType: YoutubeSourceType = matchedPlaylist ? 'playlist' : 'channel';
    const ytChannelId = matchedPlaylist ? makePlaylistSourceKey(matchedPlaylist.playlistId) : cand.channelId;
    if (seenSourceKeys.has(ytChannelId)) continue;
    seenSourceKeys.add(ytChannelId);

    const sampleTitleMap = new Map(cand.sampledTitles.map((t) => [t.ytVideoId, t.title]));
    const rawPreview = Array.isArray(rec.sample_preview) ? rec.sample_preview : [];
    const previewMap = new Map<string, ScoutedSourceSample>();

    for (const p of rawPreview) {
      if (!p || typeof p !== 'object') continue;
      const pRec = p as Record<string, unknown>;
      const vid = typeof pRec.yt_video_id === 'string' ? pRec.yt_video_id.trim() : '';
      const matchedTitle = sampleTitleMap.get(vid);
      if (!matchedTitle) continue;
      const decision = pRec.decision === 'reject' ? 'reject' : 'allow';
      const reason =
        typeof pRec.reason === 'string' && pRec.reason.trim()
          ? pRec.reason.trim().slice(0, 120)
          : null;
      previewMap.set(vid, { yt_video_id: vid, title: matchedTitle, decision, reason });
    }

    for (const s of cand.sampledTitles.slice(0, 8)) {
      if (!previewMap.has(s.ytVideoId)) {
        previewMap.set(s.ytVideoId, {
          yt_video_id: s.ytVideoId,
          title: s.title,
          decision: 'allow',
          reason: null,
        });
      }
    }

    proposedSources.push({
      yt_channel_id: ytChannelId,
      channel_id: cand.channelId,
      name: matchedPlaylist ? `${cand.channelName} — ${matchedPlaylist.title}` : cand.channelName,
      rss_url: buildRssUrl(ytChannelId, sourceType),
      source_type: sourceType,
      playlist_id: matchedPlaylist ? matchedPlaylist.playlistId : null,
      playlist_title: matchedPlaylist ? matchedPlaylist.title : null,
      rationale: typeof rec.rationale === 'string' ? rec.rationale.trim().slice(0, 240) : '',
      selected: true,
      sample_titles: [...previewMap.values()].slice(0, 10),
    });

    if (proposedSources.length >= 10) break;
  }

  if (proposedSources.length === 0) {
    return {
      ok: false,
      error: 'Director did not find any candidate sources matching the Show Bible.',
    };
  }

  const directorMemo =
    (typeof cData.director_memo === 'string' && cData.director_memo.trim()) ||
    (typeof pData.director_memo === 'string' && pData.director_memo.trim()) ||
    `Scouted ${proposedSources.length} source(s) for ${channelName}.`;

  const payload: ScoutDraftPayload = {
    director_memo: directorMemo.slice(0, 1000),
    channel: {
      channel_number: channelNumber,
      name: channelName,
      vibe,
      channel_tempo: channelTempo,
      show_bible: showBible,
      max_video_age_hours: maxVideoAgeHours,
      expires_at: expiresAt,
      scout_topic: topic.slice(0, 200),
      overnight_scout_enabled: false,
      rewrite_titles: Boolean(pData.rewrite_titles),
      loop_pool: pData.loop_pool === false ? false : true,
      repeat_cooldown_hours: repeatCooldownHours,
      broadcast_start_hour: hasWindow ? startH : null,
      broadcast_end_hour: hasWindow ? endH : null,
      sources: proposedSources,
    },
  };

  const info = db
    .prepare(
      `INSERT INTO director_drafts (kind, status, director_memo, proposal_json)
       VALUES ('scout_channel', 'pending', ?, ?)`,
    )
    .run(payload.director_memo, JSON.stringify(payload));

  const row = db
    .prepare('SELECT * FROM director_drafts WHERE id = ?')
    .get(info.lastInsertRowid) as DirectorDraftRow;

  deps.onProgress?.({
    status: 'completed',
    step: `Draft #${row.id} ready with ${proposedSources.length} curated source(s).`,
    progressPct: 100,
    draftId: row.id,
  });

  return { ok: true, draft: toDraftView(row) };
}

const scoutJobs = new Map<string, ScoutJobState>();

function pruneScoutJobs(): void {
  if (scoutJobs.size <= 50) return;
  const oldestKey = scoutJobs.keys().next().value;
  if (oldestKey) scoutJobs.delete(oldestKey);
}

export function getScoutJob(jobId: string): ScoutJobState | null {
  return scoutJobs.get(jobId) ?? null;
}

/**
 * Launch an async Scout job in the background and return its initial job status immediately.
 */
export function startScoutChannelJob(
  db: DB,
  params: { topic: string; tempoHint?: 'auto' | 'evergreen' | 'news_desk' },
  deps: { fetchFn?: typeof fetch; jitterMs?: [number, number]; maxHttpRequests?: number } = {},
): ScoutJobState {
  const jobId = randomUUID();
  const nowIso = new Date().toISOString();
  const state: ScoutJobState = {
    jobId,
    topic: params.topic.trim(),
    tempoHint: params.tempoHint ?? 'auto',
    status: 'queued',
    step: 'Queued channel scout…',
    progressPct: 5,
    draftId: null,
    error: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  scoutJobs.set(jobId, state);
  pruneScoutJobs();

  const updateJob = (patch: Partial<ScoutJobState>) => {
    const current = scoutJobs.get(jobId);
    if (!current) return;
    scoutJobs.set(jobId, {
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    });
  };

  void (async () => {
    try {
      const res = await scoutChannelNow(db, params, {
        ...deps,
        onProgress: updateJob,
      });
      if (!res.ok) {
        updateJob({
          status: 'failed',
          step: 'Scout failed',
          progressPct: 100,
          error: res.error,
        });
      } else {
        updateJob({
          status: 'completed',
          step: `Draft #${res.draft.id} ready for review`,
          progressPct: 100,
          draftId: res.draft.id,
          error: null,
        });
      }
    } catch (err) {
      updateJob({
        status: 'failed',
        step: 'Scout failed',
        progressPct: 100,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  })();

  return state;
}

/**
 * Additively apply a `scout_channel` draft:
 * - NEVER deletes or modifies unrelated existing tv_channels.
 * - Upserts approved channel/playlist sources, creates the single new tv_channels row
 *   (or appends sources to target_channel_id for overnight re-scout drafts),
 *   polls the new sources, runs Show Bible filtering, and builds ONLY that channel's schedule.
 */
export async function applyScoutChannelDraft(
  db: DB,
  draftId: number,
  editedChannel?: Partial<ScoutedChannelProposal>,
  options: { fetchFn?: typeof fetch; skipPoll?: boolean; now?: Date } = {},
): Promise<{
  draft: DirectorDraftView;
  channel: TvChannelRow;
  sourcesAdded: number;
  videosPolled: number;
  filterResult: TopicFilterResult;
  slotsCreated: number;
  pollErrors: string[];
}> {
  const row = db.prepare('SELECT * FROM director_drafts WHERE id = ?').get(draftId) as
    | DirectorDraftRow
    | undefined;
  if (!row) {
    throw new Error('Director draft not found.');
  }
  if (row.kind !== 'scout_channel') {
    throw new Error('Draft is not a scout_channel draft.');
  }

  const stored = toDraftView(row);
  if (!stored.scout?.channel) {
    throw new Error('Scout draft payload is missing channel details.');
  }

  const base = stored.scout.channel;
  const merged: ScoutedChannelProposal = {
    ...base,
    ...(editedChannel ?? {}),
    channel_number:
      editedChannel?.channel_number !== undefined
        ? Number(editedChannel.channel_number)
        : base.channel_number,
    name: (editedChannel?.name ?? base.name).trim().slice(0, 80),
    vibe: (editedChannel?.vibe ?? base.vibe ?? '').trim().slice(0, 160),
    channel_tempo:
      (editedChannel?.channel_tempo ?? base.channel_tempo) === 'news_desk'
        ? 'news_desk'
        : 'evergreen',
    show_bible: (editedChannel?.show_bible ?? base.show_bible ?? '').trim().slice(0, 800),
    max_video_age_hours:
      editedChannel?.max_video_age_hours !== undefined
        ? editedChannel.max_video_age_hours !== null && Number(editedChannel.max_video_age_hours) > 0
          ? Math.round(Number(editedChannel.max_video_age_hours))
          : null
        : base.max_video_age_hours,
    expires_at:
      editedChannel?.expires_at !== undefined
        ? normalizeIsoDateTime(editedChannel.expires_at)
        : base.expires_at,
    scout_topic: (editedChannel?.scout_topic ?? base.scout_topic ?? '').trim().slice(0, 200),
    overnight_scout_enabled:
      editedChannel?.overnight_scout_enabled !== undefined
        ? Boolean(editedChannel.overnight_scout_enabled)
        : Boolean(base.overnight_scout_enabled),
    rewrite_titles:
      editedChannel?.rewrite_titles !== undefined
        ? Boolean(editedChannel.rewrite_titles)
        : Boolean(base.rewrite_titles),
    loop_pool:
      editedChannel?.loop_pool !== undefined
        ? Boolean(editedChannel.loop_pool)
        : base.loop_pool !== false,
    repeat_cooldown_hours:
      editedChannel?.repeat_cooldown_hours !== undefined
        ? Math.max(0, Math.round(Number(editedChannel.repeat_cooldown_hours) || 0))
        : base.repeat_cooldown_hours,
    broadcast_start_hour:
      editedChannel?.broadcast_start_hour !== undefined
        ? normalizeHHMM(editedChannel.broadcast_start_hour)
        : base.broadcast_start_hour,
    broadcast_end_hour:
      editedChannel?.broadcast_end_hour !== undefined
        ? normalizeHHMM(editedChannel.broadcast_end_hour)
        : base.broadcast_end_hour,
    sources: Array.isArray(editedChannel?.sources) ? editedChannel.sources : base.sources,
  };

  if (!merged.name) {
    throw new Error('Channel name is required.');
  }

  const selectedSources = merged.sources.filter((s) => s && s.selected !== false);
  if (selectedSources.length === 0) {
    throw new Error('Select at least one YouTube source before applying this scouted channel.');
  }

  const pollPriority: PollPriority = merged.channel_tempo === 'news_desk' ? 'hourly' : 'normal';
  const parsedSources: ParsedChannelInput[] = [];
  const seenKeys = new Set<string>();

  for (const s of selectedSources) {
    const sourceType: YoutubeSourceType =
      s.source_type === 'playlist' && s.playlist_id ? 'playlist' : 'channel';
    const key =
      sourceType === 'playlist' && s.playlist_id
        ? makePlaylistSourceKey(s.playlist_id)
        : (s.channel_id || s.yt_channel_id).trim();
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);
    parsedSources.push({
      ytChannelId: key,
      name: (s.name || key).trim().slice(0, 120),
      rssUrl: s.rss_url?.trim() || buildRssUrl(key, sourceType),
      sourceType,
      pollPriority,
    });
  }

  if (parsedSources.length === 0) {
    throw new Error('No valid YouTube sources selected.');
  }

  const fetchFn = options.fetchFn ?? fetch;
  const now = options.now ?? new Date();

  let targetChannelId = 0;
  let sourcesAdded = 0;
  const sourceIds: number[] = [];

  const tx = db.transaction(() => {
    const upserted = upsertSources(db, parsedSources);
    sourcesAdded = upserted.added;

    const findSrcStmt = db.prepare('SELECT id FROM youtube_sources WHERE yt_channel_id = ?');
    for (const ps of parsedSources) {
      const found = findSrcStmt.get(ps.ytChannelId) as { id: number } | undefined;
      if (found) sourceIds.push(found.id);
    }

    const existingTarget =
      merged.target_channel_id && Number.isInteger(merged.target_channel_id)
        ? (db.prepare('SELECT * FROM tv_channels WHERE id = ?').get(merged.target_channel_id) as
            | TvChannelRow
            | undefined)
        : undefined;

    if (existingTarget) {
      targetChannelId = existingTarget.id;
      merged.channel_number = existingTarget.channel_number;
    } else {
      const existingNumbers = (
        db.prepare('SELECT channel_number FROM tv_channels').all() as Array<{ channel_number: number }>
      ).map((r) => r.channel_number);
      const usedSet = new Set(existingNumbers);

      if (!Number.isInteger(merged.channel_number) || merged.channel_number <= 0) {
        merged.channel_number = suggestNextChannelNumber(existingNumbers);
      } else if (usedSet.has(merged.channel_number)) {
        if (editedChannel?.channel_number !== undefined) {
          throw new Error(`Channel number ${merged.channel_number} is already in use.`);
        }
        merged.channel_number = suggestNextChannelNumber(existingNumbers);
      }

      const hasValidWin = Boolean(
        merged.broadcast_start_hour &&
          merged.broadcast_end_hour &&
          merged.broadcast_start_hour !== merged.broadcast_end_hour,
      );

      const chInfo = db
        .prepare(
          `INSERT INTO tv_channels
            (channel_number, name, enabled, channel_mode, channel_mode_config, rewrite_titles, loop_pool, repeat_cooldown_hours, broadcast_start_hour, broadcast_end_hour, show_bible, channel_tempo, max_video_age_hours, expires_at, scout_topic, overnight_scout_enabled)
           VALUES (?, ?, 1, 'youtube', '{}', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          merged.channel_number,
          merged.name,
          merged.rewrite_titles ? 1 : 0,
          merged.loop_pool ? 1 : 0,
          merged.repeat_cooldown_hours,
          hasValidWin ? merged.broadcast_start_hour : null,
          hasValidWin ? merged.broadcast_end_hour : null,
          merged.show_bible || null,
          merged.channel_tempo,
          merged.max_video_age_hours,
          merged.expires_at,
          merged.scout_topic || null,
          merged.overnight_scout_enabled ? 1 : 0,
        );
      targetChannelId = Number(chInfo.lastInsertRowid);
    }

    const insertMap = db.prepare(
      'INSERT OR IGNORE INTO channel_source_map (tv_channel_id, youtube_source_id) VALUES (?, ?)',
    );
    for (const sid of sourceIds) {
      insertMap.run(targetChannelId, sid);
    }

    const updatedPayload: ScoutDraftPayload = {
      director_memo: stored.scout?.director_memo ?? row.director_memo,
      channel: merged,
    };
    db.prepare(
      `UPDATE director_drafts
       SET status = 'applied', proposal_json = ?, applied_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
    ).run(JSON.stringify(updatedPayload), draftId);
  });
  tx();

  let videosPolled = 0;
  const addedVideoIds: string[] = [];
  const pollErrors: string[] = [];

  if (!options.skipPoll) {
    const srcStmt = db.prepare('SELECT * FROM youtube_sources WHERE id = ?');
    for (const sid of sourceIds) {
      const srcRow = srcStmt.get(sid) as YoutubeSourceRow | undefined;
      if (!srcRow) continue;
      try {
        const pollRes = await pollSource(db, srcRow, fetchFn, now);
        videosPolled += pollRes.added;
        addedVideoIds.push(...pollRes.addedVideoIds);
      } catch (err) {
        pollErrors.push(err instanceof Error ? err.message : String(err));
      }
    }
  }

  const channelRow = db.prepare('SELECT * FROM tv_channels WHERE id = ?').get(targetChannelId) as TvChannelRow;

  let filterResult: TopicFilterResult = {
    channelsEvaluated: 0,
    candidates: 0,
    allowed: 0,
    rejected: 0,
    batches: 0,
    errors: [],
    skippedDisabled: false,
  };
  if (!options.skipPoll) {
    filterResult = await evaluatePendingChannelFilters(db, {
      channelId: channelRow.id,
      fetchFn,
    });
    if (channelRow.rewrite_titles && addedVideoIds.length > 0) {
      await rewritePendingTitles(db, { videoIds: addedVideoIds, fetchFn });
    }
  }

  const slotsCreated = await rebuildChannelSchedule(db, channelRow, { fetchFn, now });
  const updatedRow = db.prepare('SELECT * FROM director_drafts WHERE id = ?').get(draftId) as DirectorDraftRow;

  return {
    draft: toDraftView(updatedRow),
    channel: channelRow,
    sourcesAdded,
    videosPolled,
    filterResult,
    slotsCreated,
    pollErrors,
  };
}

/**
 * Determine whether the gentle overnight re-scout should run on this hourly tick.
 * Runs at most once every 24h (preferably inside the configured maintenance window)
 * and only when at least one active, non-expired channel has `overnight_scout_enabled = 1`.
 */
export function isOvernightScoutDue(db: DB, now: Date = new Date()): boolean {
  const settings = getSettings(db);
  if (settings.llm_provider === 'disabled') return false;

  const eligible = db
    .prepare(
      `SELECT id, expires_at FROM tv_channels
       WHERE enabled = 1 AND overnight_scout_enabled = 1`,
    )
    .all() as Array<{ id: number; expires_at: string | null }>;

  const hasNonExpired = eligible.some((ch) => {
    if (!ch.expires_at) return true;
    const expMs = new Date(ch.expires_at).getTime();
    return !Number.isFinite(expMs) || now.getTime() < expMs;
  });
  if (!hasNonExpired) return false;

  if (settings.overnight_scout_last_run_at) {
    const lastMs = new Date(settings.overnight_scout_last_run_at).getTime();
    if (Number.isFinite(lastMs)) {
      const elapsedMs = now.getTime() - lastMs;
      if (elapsedMs < 20 * 3600 * 1000) return false;
      if (elapsedMs >= 24 * 3600 * 1000) return true;
    }
  }

  if (settings.maintenance_enabled) {
    return isTimeInRange(localMinutesOfDay(now), settings.maintenance_start, settings.maintenance_end);
  }
  return true;
}

/**
 * Gentle overnight discovery check: runs at most 1 search query for 1 enabled channel
 * (`overnight_scout_enabled = 1`) and saves any discovered additions as a pending draft.
 */
export async function runOvernightScoutCheck(
  db: DB,
  options: { now?: Date; fetchFn?: typeof fetch; jitterMs?: [number, number]; skipPoll?: boolean } = {},
): Promise<{
  checked: boolean;
  channelId?: number;
  draftId?: number;
  autoApplied?: boolean;
  sourcesAdded?: number;
  skippedReason?: string;
}> {
  const now = options.now ?? new Date();
  const fetchFn = options.fetchFn ?? fetch;
  const [jitterMin, jitterMax] = options.jitterMs ?? [400, 800];

  updateSettings(db, { overnight_scout_last_run_at: now.toISOString() });

  const candidates = db
    .prepare(
      `SELECT * FROM tv_channels
       WHERE enabled = 1 AND overnight_scout_enabled = 1
       ORDER BY id ASC`,
    )
    .all() as TvChannelRow[];

  const pendingScoutDrafts = db
    .prepare("SELECT proposal_json FROM director_drafts WHERE kind = 'scout_channel' AND status = 'pending'")
    .all() as Array<{ proposal_json: string }>;
  const pendingTargetIds = new Set<number>();
  for (const d of pendingScoutDrafts) {
    try {
      const p = JSON.parse(d.proposal_json) as ScoutDraftPayload;
      if (p?.channel?.target_channel_id) pendingTargetIds.add(p.channel.target_channel_id);
    } catch {
      // ignore
    }
  }

  const targetChannel = candidates.find((ch) => {
    if (pendingTargetIds.has(ch.id)) return false;
    if (!ch.expires_at) return true;
    const expMs = new Date(ch.expires_at).getTime();
    return !Number.isFinite(expMs) || now.getTime() < expMs;
  });

  if (!targetChannel) {
    return { checked: false, skippedReason: 'No eligible overnight-scout channels ready.' };
  }

  const mappedKeys = new Set(
    (
      db
        .prepare(
          `SELECT ys.yt_channel_id
           FROM channel_source_map csm
           INNER JOIN youtube_sources ys ON ys.id = csm.youtube_source_id
           WHERE csm.tv_channel_id = ?`,
        )
        .all(targetChannel.id) as Array<{ yt_channel_id: string }>
    ).map((r) => r.yt_channel_id),
  );

  const query = (targetChannel.scout_topic || targetChannel.name).trim();
  const effectiveRecency = (() => {
    const r = targetChannel.scout_recency;
    if (r === 'hour' || r === 'today' || r === 'week' || r === 'month') return r;
    if (r === 'any') return undefined;
    return targetChannel.channel_tempo === 'news_desk' ? 'week' : undefined;
  })();
  const hits = await searchYoutubeVideos(query, {
    maxResults: 10,
    recency: effectiveRecency,
    fetchFn,
  });

  const newCreators = new Map<
    string,
    { channelId: string; channelName: string; sampledTitles: Array<{ ytVideoId: string; title: string }> }
  >();
  for (const v of hits) {
    if (mappedKeys.has(v.channelId)) continue;
    const entry = newCreators.get(v.channelId) ?? {
      channelId: v.channelId,
      channelName: v.channelName,
      sampledTitles: [],
    };
    entry.sampledTitles.push({ ytVideoId: v.ytVideoId, title: v.title });
    newCreators.set(v.channelId, entry);
  }

  const topNew = [...newCreators.values()].slice(0, 3);
  if (topNew.length === 0) {
    return { checked: true, channelId: targetChannel.id, skippedReason: 'No new creators found.' };
  }

  for (const cand of topNew) {
    await sleepJitter(jitterMin, jitterMax);
    const rss = await fetchRecentRssTitles(buildRssUrl(cand.channelId, 'channel'), 8, fetchFn);
    if (rss.items.length > 0) {
      const seenVid = new Set(cand.sampledTitles.map((t) => t.ytVideoId));
      for (const item of rss.items) {
        if (!seenVid.has(item.ytVideoId)) {
          cand.sampledTitles.push({ ytVideoId: item.ytVideoId, title: item.title });
        }
      }
    }
  }

  const llmRes = await callLlmJson<Record<string, unknown>>(
    db,
    {
      systemPrompt: OVERNIGHT_SCOUT_SYSTEM_PROMPT,
      userPrompt: JSON.stringify(
        {
          channel_name: targetChannel.name,
          show_bible: targetChannel.show_bible || targetChannel.name,
          candidates: topNew.map((c) => ({
            channel_id: c.channelId,
            name: c.channelName,
            sample_titles: c.sampledTitles.slice(0, 8),
          })),
        },
        null,
        2,
      ),
      maxTokens: 2048,
      timeoutMs: 30_000,
      temperature: 0.2,
    },
    fetchFn,
  );

  if (!llmRes.ok) {
    return { checked: true, channelId: targetChannel.id, skippedReason: llmRes.error };
  }

  const rawSelected = Array.isArray(llmRes.data?.selected_sources) ? llmRes.data.selected_sources : [];
  const byId = new Map(topNew.map((c) => [c.channelId, c]));
  const proposedSources: ScoutedProposedSource[] = [];

  for (const item of rawSelected) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const cid = typeof rec.channel_id === 'string' ? rec.channel_id.trim() : '';
    const cand = byId.get(cid);
    if (!cand) continue;

    proposedSources.push({
      yt_channel_id: cand.channelId,
      channel_id: cand.channelId,
      name: cand.channelName,
      rss_url: buildRssUrl(cand.channelId, 'channel'),
      source_type: 'channel',
      playlist_id: null,
      playlist_title: null,
      rationale: typeof rec.rationale === 'string' ? rec.rationale.trim().slice(0, 240) : '',
      selected: true,
      sample_titles: cand.sampledTitles.slice(0, 6).map((t) => ({
        yt_video_id: t.ytVideoId,
        title: t.title,
        decision: 'allow',
        reason: null,
      })),
    });
  }

  if (proposedSources.length === 0) {
    return { checked: true, channelId: targetChannel.id, skippedReason: 'No candidates matched Show Bible.' };
  }

  const memo =
    typeof llmRes.data?.director_memo === 'string' && llmRes.data.director_memo.trim()
      ? llmRes.data.director_memo.trim().slice(0, 1000)
      : `Overnight scout found ${proposedSources.length} new source candidate(s) for ${targetChannel.name}.`;

  const payload: ScoutDraftPayload = {
    director_memo: memo,
    channel: {
      target_channel_id: targetChannel.id,
      channel_number: targetChannel.channel_number,
      name: targetChannel.name,
      vibe: `Overnight additions for ${targetChannel.name}`,
      channel_tempo: targetChannel.channel_tempo === 'news_desk' ? 'news_desk' : 'evergreen',
      show_bible: targetChannel.show_bible ?? '',
      max_video_age_hours: targetChannel.max_video_age_hours ?? null,
      expires_at: targetChannel.expires_at ?? null,
      scout_topic: targetChannel.scout_topic ?? targetChannel.name,
      overnight_scout_enabled: Boolean(targetChannel.overnight_scout_enabled),
      rewrite_titles: Boolean(targetChannel.rewrite_titles),
      loop_pool: targetChannel.loop_pool !== 0,
      repeat_cooldown_hours: Number(targetChannel.repeat_cooldown_hours ?? 24),
      broadcast_start_hour: targetChannel.broadcast_start_hour ?? null,
      broadcast_end_hour: targetChannel.broadcast_end_hour ?? null,
      sources: proposedSources,
    },
  };

  const info = db
    .prepare(
      `INSERT INTO director_drafts (kind, status, director_memo, proposal_json)
       VALUES ('scout_channel', 'pending', ?, ?)`,
    )
    .run(memo, JSON.stringify(payload));

  const draftId = Number(info.lastInsertRowid);

  if (targetChannel.overnight_scout_auto_apply) {
    const applied = await applyScoutChannelDraft(db, draftId, undefined, {
      fetchFn,
      now,
      skipPoll: options.skipPoll,
    });
    return {
      checked: true,
      channelId: targetChannel.id,
      draftId,
      autoApplied: true,
      sourcesAdded: applied.sourcesAdded,
    };
  }

  return {
    checked: true,
    channelId: targetChannel.id,
    draftId,
    autoApplied: false,
  };
}
