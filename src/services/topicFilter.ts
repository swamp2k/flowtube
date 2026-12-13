import type { DB } from '../db/index.js';
import { callLlmJson } from './llm.js';

export interface TopicFilterOptions {
  /** Scope evaluation to a single channel (e.g. when re-running after editing its Show Bible). */
  channelId?: number;
  /** Optional list of newly ingested video IDs to scope evaluation. */
  videoIds?: string[];
  /** Clear existing channel_video_filters rows for `channelId` before scoring. */
  forceReevaluate?: boolean;
  batchSize?: number;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

export interface TopicFilterResult {
  channelsEvaluated: number;
  candidates: number;
  allowed: number;
  rejected: number;
  batches: number;
  errors: string[];
  skippedDisabled: boolean;
}

interface ChannelBibleRow {
  id: number;
  name: string;
  show_bible: string;
}

interface CandidateFilterVideo {
  yt_video_id: string;
  title: string;
  source_name: string;
  description_snippet: string;
}

const TOPIC_FILTER_SYSTEM_PROMPT = `You are a television broadcast standards & programming editor filtering YouTube videos against a channel's Show Bible.

Rules:
- Judge each candidate video strictly against the channel's Show Bible ("Airs:" vs. "Cuts:").
- When a video plausibly fits the channel's tone/topic or is borderline, mark decision as "allow".
- Only mark decision as "reject" when the video clearly belongs in the Cuts list or is obviously off-topic filler (e.g., gear unboxing, channel Q&A, unrelated game/vlog) that violates the Show Bible.
- Keep "reason" brief and factual (under 80 characters).
- Return ONLY a valid JSON object matching this exact schema:
{
  "decisions": {
    "<video_id>": { "decision": "allow" | "reject", "reason": "<short reason>" }
  }
}`;

function parseDecisionEntry(raw: unknown): { decision: 'allow' | 'reject'; reason: string | null } | null {
  if (typeof raw === 'string') {
    const norm = raw.trim().toLowerCase();
    if (norm === 'allow' || norm === 'reject') {
      return { decision: norm, reason: null };
    }
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const decRaw = typeof rec.decision === 'string' ? rec.decision.trim().toLowerCase() : '';
  if (decRaw !== 'allow' && decRaw !== 'reject') return null;
  const reason =
    typeof rec.reason === 'string' && rec.reason.trim()
      ? rec.reason.replace(/\s+/g, ' ').trim().slice(0, 140)
      : null;
  return { decision: decRaw, reason };
}

/**
 * Evaluate un-scored mapped videos against each enabled channel's `show_bible`
 * and persist per-channel decisions in `channel_video_filters`.
 *
 * NEVER overwrites global `videos.bouncer_status` (sources may be shared across channels).
 * Fails safely: when the LLM is disabled, times out, or errors, unscored videos stay eligible.
 */
export async function evaluatePendingChannelFilters(
  db: DB,
  options: TopicFilterOptions = {},
): Promise<TopicFilterResult> {
  const batchSize = Math.max(1, Math.min(options.batchSize ?? 30, 30));
  const fetchFn = options.fetchFn ?? fetch;

  const channels = (
    options.channelId !== undefined
      ? db
          .prepare(
            `SELECT id, name, show_bible
             FROM tv_channels
             WHERE id = ? AND enabled = 1 AND show_bible IS NOT NULL AND TRIM(show_bible) != ''`,
          )
          .all(options.channelId)
      : db
          .prepare(
            `SELECT id, name, show_bible
             FROM tv_channels
             WHERE enabled = 1 AND show_bible IS NOT NULL AND TRIM(show_bible) != ''
             ORDER BY channel_number ASC`,
          )
          .all()
  ) as ChannelBibleRow[];

  if (channels.length === 0) {
    return {
      channelsEvaluated: 0,
      candidates: 0,
      allowed: 0,
      rejected: 0,
      batches: 0,
      errors: [],
      skippedDisabled: false,
    };
  }

  if (options.forceReevaluate && options.channelId !== undefined) {
    db.prepare('DELETE FROM channel_video_filters WHERE tv_channel_id = ?').run(options.channelId);
  }

  const upsertFilter = db.prepare(
    `INSERT OR REPLACE INTO channel_video_filters (tv_channel_id, yt_video_id, decision, reason, evaluated_at)
     VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)`,
  );

  let channelsEvaluated = 0;
  let totalCandidates = 0;
  let allowed = 0;
  let rejected = 0;
  let batches = 0;
  const errors: string[] = [];

  for (const channel of channels) {
    let candidates: CandidateFilterVideo[];
    if (options.videoIds && options.videoIds.length > 0) {
      const placeholders = options.videoIds.map(() => '?').join(', ');
      candidates = db
        .prepare(
          `SELECT DISTINCT v.yt_video_id, v.title, ys.name AS source_name,
                  SUBSTR(COALESCE(v.description, ''), 1, 200) AS description_snippet
           FROM videos v
           INNER JOIN youtube_sources ys ON ys.id = v.youtube_source_id
           INNER JOIN channel_source_map csm ON csm.youtube_source_id = v.youtube_source_id
           WHERE csm.tv_channel_id = ?
             AND ys.enabled = 1
             AND v.bouncer_status != 'blocked'
             AND NOT EXISTS (
               SELECT 1 FROM channel_video_filters cvf
               WHERE cvf.tv_channel_id = ? AND cvf.yt_video_id = v.yt_video_id
             )
             AND v.yt_video_id IN (${placeholders})
           ORDER BY v.published_at DESC`,
        )
        .all(channel.id, channel.id, ...options.videoIds) as CandidateFilterVideo[];
    } else {
      candidates = db
        .prepare(
          `SELECT DISTINCT v.yt_video_id, v.title, ys.name AS source_name,
                  SUBSTR(COALESCE(v.description, ''), 1, 200) AS description_snippet
           FROM videos v
           INNER JOIN youtube_sources ys ON ys.id = v.youtube_source_id
           INNER JOIN channel_source_map csm ON csm.youtube_source_id = v.youtube_source_id
           WHERE csm.tv_channel_id = ?
             AND ys.enabled = 1
             AND v.bouncer_status != 'blocked'
             AND NOT EXISTS (
               SELECT 1 FROM channel_video_filters cvf
               WHERE cvf.tv_channel_id = ? AND cvf.yt_video_id = v.yt_video_id
             )
           ORDER BY v.published_at DESC
           LIMIT 150`,
        )
        .all(channel.id, channel.id) as CandidateFilterVideo[];
    }

    if (candidates.length === 0) continue;

    channelsEvaluated++;
    totalCandidates += candidates.length;

    for (let i = 0; i < candidates.length; i += batchSize) {
      const chunk = candidates.slice(i, i + batchSize);
      batches++;

      const payload = chunk.map((v) => ({
        video_id: v.yt_video_id,
        creator: v.source_name,
        title: v.title,
        ...(v.description_snippet.trim() ? { description: v.description_snippet.trim() } : {}),
      }));

      const res = await callLlmJson<Record<string, unknown>>(
        db,
        {
          systemPrompt: TOPIC_FILTER_SYSTEM_PROMPT,
          userPrompt: [
            `Channel: ${channel.name}`,
            `Show Bible: ${channel.show_bible}`,
            '',
            'Evaluate these candidate videos and return JSON { "decisions": { "<video_id>": { "decision": "allow" | "reject", "reason": "..." } } }:',
            JSON.stringify(payload, null, 2),
          ].join('\n'),
          maxTokens: 4096,
          timeoutMs: options.timeoutMs ?? 25_000,
          temperature: 0.1,
        },
        fetchFn,
      );

      if (!res.ok) {
        if (res.disabled) {
          return {
            channelsEvaluated,
            candidates: totalCandidates,
            allowed,
            rejected,
            batches,
            errors: [],
            skippedDisabled: true,
          };
        }
        errors.push(`Channel ${channel.name}: ${res.error}`);
        continue;
      }

      if (!res.data || typeof res.data !== 'object' || Array.isArray(res.data)) {
        errors.push(`Channel ${channel.name}: LLM response was not a JSON object`);
        continue;
      }

      const rawMap =
        res.data.decisions && typeof res.data.decisions === 'object' && !Array.isArray(res.data.decisions)
          ? (res.data.decisions as Record<string, unknown>)
          : (res.data as Record<string, unknown>);

      const validIds = new Set(chunk.map((c) => c.yt_video_id));
      const tx = db.transaction(() => {
        for (const [videoId, entry] of Object.entries(rawMap)) {
          if (!validIds.has(videoId)) continue;
          const parsed = parseDecisionEntry(entry);
          if (!parsed) continue;
          upsertFilter.run(channel.id, videoId, parsed.decision, parsed.reason);
          if (parsed.decision === 'allow') allowed++;
          else rejected++;
        }
      });
      tx();
    }
  }

  return {
    channelsEvaluated,
    candidates: totalCandidates,
    allowed,
    rejected,
    batches,
    errors,
    skippedDisabled: false,
  };
}
