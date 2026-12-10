import type { DB } from '../db/index.js';
import { callLlmJson } from './llm.js';

export interface TitleRewriteOptions {
  /** Optional list of newly ingested video IDs to scope rewriting; if omitted, rewrites all pending un-rewritten videos for opt-in channels. */
  videoIds?: string[];
  batchSize?: number;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

export interface TitleRewriteResult {
  candidates: number;
  rewritten: number;
  batches: number;
  errors: string[];
  skippedDisabled: boolean;
}

interface CandidateVideo {
  yt_video_id: string;
  title: string;
  source_name: string;
}

const TITLE_REWRITER_SYSTEM_PROMPT = `You rewrite sensationalized YouTube video titles into calm, clear, factual cable-TV guide (EPG) titles.

Rules:
- Strip clickbait hype ("INSANE!", "YOU WON'T BELIEVE", "EXPOSED!", excessive exclamation marks, emojis, ALL-CAPS shouting).
- Keep titles concise, natural, and informative (title case, ideally under 80 characters).
- ALWAYS preserve meaningful identifiers: episode numbers, part numbers, product names, model numbers, game/movie titles, and years.
- Do not invent facts that are not implied by the original title or channel name.
- Return ONLY a valid JSON object mapping each video_id to its rewritten epg_title string: { "<video_id>": "<clean epg_title>" }.`;

/**
 * Batch-rewrite un-rewritten video titles belonging to channels with `rewrite_titles = 1`.
 * Writes ONLY to `videos.epg_title` (never mutates `videos.title`).
 * Fails safely: if the LLM is disabled, times out, or errors, leaves `epg_title` NULL.
 */
export async function rewritePendingTitles(
  db: DB,
  options: TitleRewriteOptions = {},
): Promise<TitleRewriteResult> {
  const batchSize = Math.max(1, Math.min(options.batchSize ?? 20, 50));
  const fetchFn = options.fetchFn ?? fetch;

  let candidates: CandidateVideo[];
  if (options.videoIds && options.videoIds.length > 0) {
    const placeholders = options.videoIds.map(() => '?').join(', ');
    candidates = db
      .prepare(
        `SELECT DISTINCT v.yt_video_id, v.title, ys.name AS source_name
         FROM videos v
         INNER JOIN youtube_sources ys ON ys.id = v.youtube_source_id
         INNER JOIN channel_source_map csm ON csm.youtube_source_id = v.youtube_source_id
         INNER JOIN tv_channels c ON c.id = csm.tv_channel_id
         WHERE c.enabled = 1
           AND c.rewrite_titles = 1
           AND (v.epg_title IS NULL OR TRIM(v.epg_title) = '')
           AND v.yt_video_id IN (${placeholders})
         ORDER BY v.published_at DESC`,
      )
      .all(...options.videoIds) as CandidateVideo[];
  } else {
    candidates = db
      .prepare(
        `SELECT DISTINCT v.yt_video_id, v.title, ys.name AS source_name
         FROM videos v
         INNER JOIN youtube_sources ys ON ys.id = v.youtube_source_id
         INNER JOIN channel_source_map csm ON csm.youtube_source_id = v.youtube_source_id
         INNER JOIN tv_channels c ON c.id = csm.tv_channel_id
         WHERE c.enabled = 1
           AND c.rewrite_titles = 1
           AND (v.epg_title IS NULL OR TRIM(v.epg_title) = '')
         ORDER BY v.published_at DESC
         LIMIT 200`,
      )
      .all() as CandidateVideo[];
  }

  if (candidates.length === 0) {
    return { candidates: 0, rewritten: 0, batches: 0, errors: [], skippedDisabled: false };
  }

  let rewritten = 0;
  let batches = 0;
  const errors: string[] = [];
  const updateStmt = db.prepare('UPDATE videos SET epg_title = ? WHERE yt_video_id = ?');

  for (let i = 0; i < candidates.length; i += batchSize) {
    const chunk = candidates.slice(i, i + batchSize);
    batches++;

    const payload = chunk.map((v) => ({
      video_id: v.yt_video_id,
      channel: v.source_name,
      original_title: v.title,
    }));

    const res = await callLlmJson<Record<string, unknown>>(
      db,
      {
        systemPrompt: TITLE_REWRITER_SYSTEM_PROMPT,
        userPrompt: `Rewrite these video titles into calm TV-guide titles and return JSON mapping video_id -> epg_title:\n${JSON.stringify(payload, null, 2)}`,
        timeoutMs: options.timeoutMs ?? 20_000,
        temperature: 0.2,
      },
      fetchFn,
    );

    if (!res.ok) {
      if (res.disabled) {
        return {
          candidates: candidates.length,
          rewritten,
          batches,
          errors: [],
          skippedDisabled: true,
        };
      }
      errors.push(res.error);
      continue;
    }

    if (!res.data || typeof res.data !== 'object' || Array.isArray(res.data)) {
      errors.push('LLM response was not a JSON object mapping video_id -> epg_title');
      continue;
    }

    const validIds = new Set(chunk.map((c) => c.yt_video_id));
    const tx = db.transaction(() => {
      for (const [videoId, rawTitle] of Object.entries(res.data)) {
        if (!validIds.has(videoId)) continue;
        if (typeof rawTitle !== 'string') continue;
        const clean = rawTitle.replace(/\s+/g, ' ').trim().slice(0, 140);
        if (!clean) continue;
        updateStmt.run(clean, videoId);
        rewritten++;
      }
    });
    tx();
  }

  return {
    candidates: candidates.length,
    rewritten,
    batches,
    errors,
    skippedDisabled: false,
  };
}
