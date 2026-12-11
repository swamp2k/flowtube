import type { DB, DirectorDraftRow, YoutubeSourceRow } from '../db/index.js';
import { callLlmJson } from './llm.js';
import { rebuildAllSchedules, type RebuildResult } from './scheduler.js';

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
}

export interface DirectorProposal {
  director_memo: string;
  channels: DirectorProposedChannel[];
}

export interface DirectorDraftView {
  id: number;
  kind: 'initial_lineup' | 'ratings_review';
  status: 'pending' | 'applied' | 'discarded';
  director_memo: string;
  channels: DirectorProposedChannel[];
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
    });
  }

  if (sanitized.length === 0) {
    throw new Error('Director proposal contained no valid channels.');
  }

  return sanitized.sort((a, b) => a.channel_number - b.channel_number);
}

function toDraftView(row: DirectorDraftRow): DirectorDraftView {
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

  const stored = toDraftView(row);
  const validIds = new Set(
    (db.prepare('SELECT id FROM youtube_sources').all() as Array<{ id: number }>).map((r) => r.id),
  );
  const finalChannels = sanitizeChannels(editedChannels ?? stored.channels, validIds);

  const tx = db.transaction(() => {
    const existingRows = db
      .prepare('SELECT id, channel_number, channel_mode FROM tv_channels')
      .all() as Array<{ id: number; channel_number: number; channel_mode: string | null }>;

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
    const existingByNumber = new Map(existingYoutubeRows.map((r) => [r.channel_number, r.id]));
    const retainedNumbers = new Set(finalChannels.map((c) => c.channel_number));

    const updateCh = db.prepare(
      `UPDATE tv_channels
       SET name = ?, rewrite_titles = ?, loop_pool = ?, repeat_cooldown_hours = ?,
           broadcast_start_hour = ?, broadcast_end_hour = ?, enabled = 1, channel_mode = 'youtube'
       WHERE id = ?`,
    );
    const insertCh = db.prepare(
      `INSERT INTO tv_channels
        (channel_number, name, rewrite_titles, loop_pool, repeat_cooldown_hours, broadcast_start_hour, broadcast_end_hour, enabled, channel_mode)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'youtube')`,
    );
    const clearMap = db.prepare('DELETE FROM channel_source_map WHERE tv_channel_id = ?');
    const insertMap = db.prepare(
      'INSERT OR IGNORE INTO channel_source_map (tv_channel_id, youtube_source_id) VALUES (?, ?)',
    );

    // Upsert in place by channel_number so retained channels keep their id, dayparts,
    // post-prime-time settings, and tune_events history intact.
    for (const ch of finalChannels) {
      let tvChannelId: number;
      const existingId = existingByNumber.get(ch.channel_number);
      if (existingId !== undefined) {
        updateCh.run(
          ch.name,
          ch.rewrite_titles ? 1 : 0,
          ch.loop_pool ? 1 : 0,
          ch.repeat_cooldown_hours,
          ch.broadcast_start_hour,
          ch.broadcast_end_hour,
          existingId,
        );
        tvChannelId = existingId;
      } else {
        const chInfo = insertCh.run(
          ch.channel_number,
          ch.name,
          ch.rewrite_titles ? 1 : 0,
          ch.loop_pool ? 1 : 0,
          ch.repeat_cooldown_hours,
          ch.broadcast_start_hour,
          ch.broadcast_end_hour,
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
