import type { ChannelTempo, DB, DirectorDraftRow, TvChannelRow } from '../db/index.js';
import { callLlmJson } from './llm.js';
import { getSettings, updateSettings } from './settings.js';
import {
  enrichSubscriptions,
  sanitizeChannels,
  type DirectorDraftView,
  type DirectorProposal,
  type DirectorProposedChannel,
} from './director.js';

export const REVIEW_INTERVAL_DAYS = 14;
export const REVIEW_INTERVAL_MS = REVIEW_INTERVAL_DAYS * 24 * 60 * 60 * 1000;
export const RETRY_BACKOFF_MS = 6 * 60 * 60 * 1000; // 6-hour retry backoff on failed webhook/LLM attempts
const REUSABLE_DRAFT_WINDOW_MS = 24 * 60 * 60 * 1000; // reuse recent pending ratings_review draft on scheduled retries

export interface ChannelRatingsStat {
  channel_id: number;
  channel_number: number;
  name: string;
  rewrite_titles: boolean;
  loop_pool: boolean;
  repeat_cooldown_hours: number;
  broadcast_start_hour: string | null;
  broadcast_end_hour: string | null;
  show_bible: string | null;
  channel_tempo: ChannelTempo;
  max_video_age_hours: number | null;
  expires_at: string | null;
  scout_topic: string | null;
  overnight_scout_enabled: boolean;
  watch_seconds: number;
  watch_minutes: number;
  watch_sessions: number;
  skip_count: number;
  source_count: number;
  active_source_count: number;
  combined_uploads_per_month: number;
  video_pool_count: number;
  upload_starved: boolean;
  source_ids: number[];
}

export interface SweepsAwards {
  couch_potato?: {
    label: 'Couch Potato' | 'Late-Night MVP';
    channel_number: number;
    name: string;
    duration_minutes: number;
    is_late_night: boolean;
    started_at: string;
  };
  hot_potato?: {
    channel_number: number;
    name: string;
    avg_skip_seconds: number;
    skip_count: number;
  };
}

export interface RatingsPeriodStats {
  period_days: number;
  since_iso: string;
  until_iso: string;
  total_watch_seconds: number;
  total_sessions: number;
  total_skips: number;
  channels: ChannelRatingsStat[];
  top_watched: Array<{ channel_number: number; name: string; watch_minutes: number }>;
  most_skipped: Array<{ channel_number: number; name: string; skip_count: number }>;
  starved_channels: Array<{
    channel_number: number;
    name: string;
    combined_uploads_per_month: number;
    video_pool_count: number;
  }>;
  sweeps_awards: SweepsAwards;
}

export interface DiscordWebhookPayload {
  username: string;
  content: string;
  embeds: Array<{
    title: string;
    description: string;
    color: number;
    fields: Array<{ name: string; value: string; inline?: boolean }>;
    footer: { text: string };
    timestamp: string;
  }>;
}

export type RatingsReviewResult =
  | {
      ok: true;
      memo: string;
      draft: DirectorDraftView | null;
      stats: RatingsPeriodStats;
      reviewUrl: string;
      webhookPayload: DiscordWebhookPayload;
      webhookSent: boolean;
      webhookStatus?: number;
      webhookError?: string;
    }
  | {
      ok: false;
      error: string;
      disabled?: boolean;
    };

const RATINGS_DIRECTOR_SYSTEM_PROMPT = `You are a sharp, witty 1990s cable television program director writing a bi-weekly "Ratings Memo" to the network owner after reviewing the last 14 days of Nielsen-style viewing habits.

Voice & Content Rules:
- Write "ratings_memo" as a punchy 3–5 line memo in a lively 1990s cable-exec voice (smart, dry, entertaining, zero corporate fluff or buzzwords).
- Call out real viewing numbers from the data: what's crushing it in watch time, which channels viewers keep flipping past (<15s skips), which channels are starving for fresh uploads, and riff briefly on any "sweeps_awards" (Couch Potato / Late-Night MVP or Remote-Control Hot Potato) when present.
- If the lineup looks healthy and needs no edits, set "has_changes": false and "channels": [].
- If you recommend concrete lineup or schedule tweaks (merging starving channels, adjusting repeat cooldowns/broadcast windows, toggling rewrite_titles, moving dormant subs to Channel 999, etc.), set "has_changes": true and return the complete proposed "channels" array using ONLY valid existing "source_id" values.
- IMPORTANT: Preserve each existing channel's current "rewrite_titles", "loop_pool", "repeat_cooldown_hours", "broadcast_start_hour", "broadcast_end_hour", "show_bible", "channel_tempo", "max_video_age_hours", "expires_at", "scout_topic", and "overnight_scout_enabled" from the stats payload unless you are intentionally changing that setting.
- Remember the owner's standing rules:
  - Keep a dedicated Comedy channel (loop_pool: true, 48–72h cooldown) when comedy subs exist.
  - Never create an MTV2 / music-video-only channel.
  - Keep a dedicated Talkshow channel with loop_pool: false and evening/late-night broadcast window (e.g. 20:00–02:00) for long-form podcasts/VODs.
  - Route dormant or oddball subs to Channel 999 Public Access.

Output STRICT valid JSON matching this schema (no markdown, no extra text):
{
  "ratings_memo": "3-5 punchy lines in 90s cable-exec voice",
  "has_changes": true,
  "channels": [
    {
      "channel_number": 1,
      "name": "Channel Name",
      "vibe": "Short energy/pacing description",
      "rewrite_titles": false,
      "loop_pool": true,
      "repeat_cooldown_hours": 24,
      "broadcast_start_hour": null,
      "broadcast_end_hour": null,
      "source_ids": [1, 2],
      "rationale": "One-sentence programming rationale"
    }
  ]
}`;

/**
 * Aggregate the last N days (default 14) of tune_events & upload health per channel.
 * Strictly ignores <15s surf flips (`is_surf_flip = 1`) from watch-time totals while
 * counting them as skips so we can identify most-skipped channels.
 */
export function aggregateRatingsStats(
  db: DB,
  options: { days?: number; now?: Date } = {},
): RatingsPeriodStats {
  const days = options.days ?? REVIEW_INTERVAL_DAYS;
  const now = options.now ?? new Date();
  const since = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  const sinceIso = since.toISOString();
  const untilIso = now.toISOString();

  const channels = db
    .prepare('SELECT * FROM tv_channels WHERE enabled = 1 ORDER BY channel_number ASC')
    .all() as TvChannelRow[];

  const tuneAggStmt = db.prepare(
    `SELECT
       COALESCE(SUM(CASE WHEN is_surf_flip = 0 THEN duration_sec ELSE 0 END), 0) AS watch_seconds,
       COALESCE(SUM(CASE WHEN is_surf_flip = 0 THEN 1 ELSE 0 END), 0) AS watch_sessions,
       COALESCE(SUM(CASE WHEN is_surf_flip = 1 THEN 1 ELSE 0 END), 0) AS skip_count
     FROM tune_events
     WHERE tv_channel_id = ? AND started_at >= ?`,
  );

  const sourceStmt = db.prepare(
    `SELECT ys.id, ys.uploads_per_month, ys.is_dormant
     FROM channel_source_map csm
     INNER JOIN youtube_sources ys ON ys.id = csm.youtube_source_id
     WHERE csm.tv_channel_id = ? AND ys.enabled = 1`,
  );

  const videoCountStmt = db.prepare(
    `SELECT COUNT(DISTINCT v.yt_video_id) AS c
     FROM videos v
     INNER JOIN channel_source_map csm ON csm.youtube_source_id = v.youtube_source_id
     INNER JOIN youtube_sources ys ON ys.id = v.youtube_source_id
     WHERE csm.tv_channel_id = ? AND ys.enabled = 1 AND v.bouncer_status != 'blocked'`,
  );

  let totalWatchSeconds = 0;
  let totalSessions = 0;
  let totalSkips = 0;

  const channelStats: ChannelRatingsStat[] = channels.map((ch) => {
    const tune = tuneAggStmt.get(ch.id, sinceIso) as {
      watch_seconds: number;
      watch_sessions: number;
      skip_count: number;
    };
    const srcs = sourceStmt.all(ch.id) as Array<{
      id: number;
      uploads_per_month: number;
      is_dormant: number;
    }>;
    const vidCount = (videoCountStmt.get(ch.id) as { c: number }).c;

    const watchSec = Number(tune.watch_seconds ?? 0);
    const sessions = Number(tune.watch_sessions ?? 0);
    const skips = Number(tune.skip_count ?? 0);
    const combinedUploads =
      Math.round(srcs.reduce((sum, s) => sum + Number(s.uploads_per_month ?? 0), 0) * 10) / 10;
    const activeSources = srcs.filter((s) => !s.is_dormant).length;

    // Channel suffers upload starvation if it has < 2 uploads/month combined or < 3 playable videos
    const uploadStarved = combinedUploads < 2 || vidCount < 3;

    totalWatchSeconds += watchSec;
    totalSessions += sessions;
    totalSkips += skips;

    return {
      channel_id: ch.id,
      channel_number: ch.channel_number,
      name: ch.name,
      rewrite_titles: Boolean(ch.rewrite_titles),
      loop_pool: ch.loop_pool !== 0,
      repeat_cooldown_hours: Number(ch.repeat_cooldown_hours ?? 24),
      broadcast_start_hour: ch.broadcast_start_hour ?? null,
      broadcast_end_hour: ch.broadcast_end_hour ?? null,
      show_bible: ch.show_bible ?? null,
      channel_tempo: ch.channel_tempo === 'news_desk' ? 'news_desk' : 'evergreen',
      max_video_age_hours: ch.max_video_age_hours ?? null,
      expires_at: ch.expires_at ?? null,
      scout_topic: ch.scout_topic ?? null,
      overnight_scout_enabled: Boolean(ch.overnight_scout_enabled),
      watch_seconds: watchSec,
      watch_minutes: Math.round((watchSec / 60) * 10) / 10,
      watch_sessions: sessions,
      skip_count: skips,
      source_count: srcs.length,
      active_source_count: activeSources,
      combined_uploads_per_month: combinedUploads,
      video_pool_count: vidCount,
      upload_starved: uploadStarved,
      source_ids: srcs.map((s) => s.id),
    };
  });

  const topWatched = [...channelStats]
    .filter((c) => c.watch_seconds > 0)
    .sort((a, b) => b.watch_seconds - a.watch_seconds)
    .slice(0, 5)
    .map((c) => ({ channel_number: c.channel_number, name: c.name, watch_minutes: c.watch_minutes }));

  const mostSkipped = [...channelStats]
    .filter((c) => c.skip_count > 0)
    .sort((a, b) => b.skip_count - a.skip_count)
    .slice(0, 5)
    .map((c) => ({ channel_number: c.channel_number, name: c.name, skip_count: c.skip_count }));

  const starvedChannels = channelStats
    .filter((c) => c.upload_starved)
    .map((c) => ({
      channel_number: c.channel_number,
      name: c.name,
      combined_uploads_per_month: c.combined_uploads_per_month,
      video_pool_count: c.video_pool_count,
    }));

  // Deterministic Sweeps Week Awards computed directly from 14-day tune_events
  const sweepsAwards: SweepsAwards = {};

  const longestSession = db
    .prepare(
      `SELECT te.duration_sec, te.started_at, c.channel_number, c.name
       FROM tune_events te
       INNER JOIN tv_channels c ON c.id = te.tv_channel_id
       WHERE c.enabled = 1 AND te.is_surf_flip = 0 AND te.started_at >= ?
       ORDER BY te.duration_sec DESC, te.started_at DESC
       LIMIT 1`,
    )
    .get(sinceIso) as
    | { duration_sec: number; started_at: string; channel_number: number; name: string }
    | undefined;

  if (longestSession && longestSession.duration_sec > 0) {
    const startHour = new Date(longestSession.started_at).getHours();
    const isLateNight = startHour >= 22 || startHour < 4;
    sweepsAwards.couch_potato = {
      label: isLateNight ? 'Late-Night MVP' : 'Couch Potato',
      channel_number: longestSession.channel_number,
      name: longestSession.name,
      duration_minutes: Math.round((longestSession.duration_sec / 60) * 10) / 10,
      is_late_night: isLateNight,
      started_at: longestSession.started_at,
    };
  }

  const fastestSkipped = db
    .prepare(
      `SELECT c.channel_number, c.name, COUNT(*) AS skip_count, AVG(te.duration_sec) AS avg_skip_sec
       FROM tune_events te
       INNER JOIN tv_channels c ON c.id = te.tv_channel_id
       WHERE c.enabled = 1 AND te.is_surf_flip = 1 AND te.started_at >= ?
       GROUP BY te.tv_channel_id
       HAVING COUNT(*) >= 2
       ORDER BY avg_skip_sec ASC, skip_count DESC
       LIMIT 1`,
    )
    .get(sinceIso) as
    | { channel_number: number; name: string; skip_count: number; avg_skip_sec: number }
    | undefined;

  if (fastestSkipped) {
    sweepsAwards.hot_potato = {
      channel_number: fastestSkipped.channel_number,
      name: fastestSkipped.name,
      avg_skip_seconds: Math.round(fastestSkipped.avg_skip_sec * 10) / 10,
      skip_count: Number(fastestSkipped.skip_count),
    };
  }

  return {
    period_days: days,
    since_iso: sinceIso,
    until_iso: untilIso,
    total_watch_seconds: totalWatchSeconds,
    total_sessions: totalSessions,
    total_skips: totalSkips,
    channels: channelStats,
    top_watched: topWatched,
    most_skipped: mostSkipped,
    starved_channels: starvedChannels,
    sweeps_awards: sweepsAwards,
  };
}

function formatDurationMinutes(seconds: number): string {
  const mins = Math.round(seconds / 60);
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

/**
 * Build a clean plain-HTTP Discord Webhook payload with the 3-5 line memo and a direct link back to FlowTube.
 */
export function buildDiscordWebhookPayload(params: {
  memo: string;
  stats: RatingsPeriodStats;
  draft: DirectorDraftView | null;
  reviewUrl: string;
  now?: Date;
}): DiscordWebhookPayload {
  const { memo, stats, draft, reviewUrl, now = new Date() } = params;

  const topText =
    stats.top_watched.length > 0
      ? stats.top_watched
          .slice(0, 3)
          .map((c) => `Ch ${c.channel_number} ${c.name} (${c.watch_minutes}m)`)
          .join('\n')
      : 'No watch sessions >15s logged yet';

  const skipText =
    stats.most_skipped.length > 0
      ? stats.most_skipped
          .slice(0, 3)
          .map((c) => `Ch ${c.channel_number} ${c.name} (${c.skip_count} skips)`)
          .join('\n')
      : 'None';

  const starvedText =
    stats.starved_channels.length > 0
      ? stats.starved_channels
          .slice(0, 3)
          .map((c) => `Ch ${c.channel_number} ${c.name} (${c.combined_uploads_per_month}/mo)`)
          .join('\n')
      : 'All channels well-fed';

  const actionLine = draft
    ? `📋 **Pending Lineup Draft #${draft.id} ready for review** (live guide untouched until you approve):\n${reviewUrl}`
    : `📺 **Open FlowTube Director Review:**\n${reviewUrl}`;

  const awardLines: string[] = [];
  if (stats.sweeps_awards.couch_potato) {
    const cp = stats.sweeps_awards.couch_potato;
    awardLines.push(
      `**${cp.label}:** Ch ${cp.channel_number} ${cp.name} (${cp.duration_minutes}m marathon${cp.is_late_night ? ', late-night' : ''})`,
    );
  }
  if (stats.sweeps_awards.hot_potato) {
    const hp = stats.sweeps_awards.hot_potato;
    awardLines.push(
      `**Remote-Control Hot Potato:** Ch ${hp.channel_number} ${hp.name} (${hp.avg_skip_seconds}s avg across ${hp.skip_count} flips)`,
    );
  }

  const fields: Array<{ name: string; value: string; inline?: boolean }> = [
    { name: 'Top Watched', value: topText, inline: true },
    { name: 'Most Skipped (<15s)', value: skipText, inline: true },
    { name: 'Upload Starvation', value: starvedText, inline: false },
  ];
  if (awardLines.length > 0) {
    fields.push({ name: '🏆 Sweeps Week Awards', value: awardLines.join('\n'), inline: false });
  }

  return {
    username: 'FlowTube TV Director',
    content: reviewUrl ? actionLine : '📺 **FlowTube 14-Day Ratings Memo**',
    embeds: [
      {
        title: `📺 14-Day Ratings Memo (${formatDurationMinutes(stats.total_watch_seconds)} watched)`,
        description: memo.slice(0, 2000),
        color: draft ? 0x0ea5e9 : 0x10b981,
        fields,
        footer: {
          text: draft
            ? `Draft #${draft.id} pending approval · FlowTube`
            : 'No lineup changes proposed · FlowTube',
        },
        timestamp: now.toISOString(),
      },
    ],
  };
}

/**
 * Send a plain HTTP POST to a Discord webhook URL. Never throws.
 */
export async function sendDiscordWebhook(
  webhookUrl: string,
  payload: DiscordWebhookPayload,
  fetchFn: typeof fetch = fetch,
): Promise<{ ok: boolean; status?: number; error?: string }> {
  const url = webhookUrl.trim();
  if (!url) return { ok: false, error: 'DISCORD_WEBHOOK_URL is not configured.' };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetchFn(url, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      return { ok: false, status: res.status, error: `Discord webhook returned HTTP ${res.status}` };
    }
    return { ok: true, status: res.status };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Check whether the 14-day scheduled Director ratings review is due,
 * respecting the 6-hour retry backoff (`director_last_attempt_at`) so failed webhooks don't spam hourly.
 */
export function isRatingsReviewDue(db: DB, now: Date = new Date()): boolean {
  const settings = getSettings(db);
  if (!settings.director_review_enabled) return false;

  if (settings.director_last_attempt_at) {
    const lastAttemptMs = new Date(settings.director_last_attempt_at).getTime();
    if (Number.isFinite(lastAttemptMs) && now.getTime() - lastAttemptMs < RETRY_BACKOFF_MS) {
      return false;
    }
  }

  if (!settings.director_last_review_at) return true;
  const lastMs = new Date(settings.director_last_review_at).getTime();
  if (!Number.isFinite(lastMs)) return true;
  return now.getTime() - lastMs >= REVIEW_INTERVAL_MS;
}

function parseSqliteTimestampMs(ts: string): number {
  const iso = ts.includes('T') ? ts : `${ts.replace(' ', 'T')}Z`;
  return new Date(iso).getTime();
}

function findRecentPendingRatingsDraft(db: DB, now: Date): DirectorDraftView | null {
  const row = db
    .prepare(
      `SELECT * FROM director_drafts
       WHERE kind = 'ratings_review' AND status = 'pending'
       ORDER BY id DESC LIMIT 1`,
    )
    .get() as DirectorDraftRow | undefined;
  if (!row) return null;

  const createdMs = parseSqliteTimestampMs(row.created_at);
  if (Number.isFinite(createdMs) && Math.abs(now.getTime() - createdMs) > REUSABLE_DRAFT_WINDOW_MS) {
    return null;
  }

  let channels: DirectorProposedChannel[] = [];
  try {
    const parsed = JSON.parse(row.proposal_json) as
      | { channels?: DirectorProposedChannel[] }
      | DirectorProposedChannel[];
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
 * Run the 14-day TV Director Ratings Review:
 * 1. Aggregate last 14 days of tune_events + upload health.
 * 2. On scheduled retries (`scheduled: true`), reuse a recent (<24h) pending ratings_review draft
 *    without calling the LLM again or inserting duplicate drafts.
 * 3. Otherwise call TV Director LLM for a 3-5 line 90s cable-exec ratings memo + optional lineup draft.
 * 4. Save any proposed changes as a pending `ratings_review` draft (NEVER alters live lineup).
 * 5. POST summary + direct review link to Discord webhook if configured.
 */
export async function runDirectorRatingsReview(
  db: DB,
  options: {
    now?: Date;
    fetchFn?: typeof fetch;
    fallbackPublicUrl?: string;
    timeoutMs?: number;
    scheduled?: boolean;
  } = {},
): Promise<RatingsReviewResult> {
  const now = options.now ?? new Date();
  const fetchFn = options.fetchFn ?? fetch;
  const settings = getSettings(db);

  // Record attempt timestamp immediately so failed runs respect the 6-hour retry backoff
  updateSettings(db, { director_last_attempt_at: now.toISOString() });

  const stats = aggregateRatingsStats(db, { days: REVIEW_INTERVAL_DAYS, now });

  let memo: string;
  let draft: DirectorDraftView | null = null;

  const reusableDraft = options.scheduled ? findRecentPendingRatingsDraft(db, now) : null;
  if (reusableDraft) {
    memo = reusableDraft.director_memo;
    draft = reusableDraft;
  } else {
    const enrichment = enrichSubscriptions(db);
    const userPrompt = [
      `14-Day Viewing & Channel Health Stats:`,
      JSON.stringify(stats, null, 2),
      `\nAll Enabled Subscriptions (${enrichment.totalEnabled} total):`,
      JSON.stringify(enrichment.subscriptions, null, 2),
    ].join('\n');

    const llmRes = await callLlmJson<Record<string, unknown>>(
      db,
      {
        systemPrompt: RATINGS_DIRECTOR_SYSTEM_PROMPT,
        userPrompt,
        maxTokens: 8192,
        timeoutMs: options.timeoutMs ?? 45_000,
        temperature: 0.5,
      },
      fetchFn,
    );

    if (!llmRes.ok) {
      return { ok: false, error: llmRes.error, disabled: llmRes.disabled };
    }

    memo =
      typeof llmRes.data?.ratings_memo === 'string' && llmRes.data.ratings_memo.trim()
        ? llmRes.data.ratings_memo.trim().slice(0, 1500)
        : 'Ratings book is in. Check the dial when you have a minute.';

    // Optionally save concrete suggestions as a pending draft (never auto-apply!)
    const hasChanges = llmRes.data?.has_changes !== false;
    const rawChannels = llmRes.data?.channels;

    if (hasChanges && Array.isArray(rawChannels) && rawChannels.length > 0) {
      const validIds = new Set(enrichment.subscriptions.map((s) => s.source_id));
      try {
        const sanitized: DirectorProposedChannel[] = sanitizeChannels(rawChannels, validIds);
        const payload: DirectorProposal = {
          director_memo: memo,
          channels: sanitized,
        };
        const info = db
          .prepare(
            `INSERT INTO director_drafts (kind, status, director_memo, proposal_json, created_at)
             VALUES ('ratings_review', 'pending', ?, ?, ?)`,
          )
          .run(memo, JSON.stringify(payload), now.toISOString());
        const row = db
          .prepare('SELECT * FROM director_drafts WHERE id = ?')
          .get(info.lastInsertRowid) as DirectorDraftRow;
        draft = {
          id: row.id,
          kind: row.kind,
          status: row.status,
          director_memo: row.director_memo,
          channels: sanitized,
          created_at: row.created_at,
          applied_at: row.applied_at,
        };
      } catch {
        // If optional channels array was invalid, still deliver the memo safely without saving a broken draft
        draft = null;
      }
    }
  }

  const publicBase = (settings.flowtube_public_url || options.fallbackPublicUrl || '').replace(/\/+$/, '');
  const reviewPath = draft
    ? `/?tab=channels&director=1&draft=${draft.id}`
    : `/?tab=channels&director=1`;
  const reviewUrl = publicBase ? `${publicBase}${reviewPath}` : reviewPath;

  const webhookPayload = buildDiscordWebhookPayload({
    memo,
    stats,
    draft,
    reviewUrl,
    now,
  });

  let webhookSent = false;
  let webhookStatus: number | undefined;
  let webhookError: string | undefined;

  if (settings.discord_webhook_url) {
    const wh = await sendDiscordWebhook(settings.discord_webhook_url, webhookPayload, fetchFn);
    webhookSent = wh.ok;
    webhookStatus = wh.status;
    webhookError = wh.error;
  } else {
    webhookError = 'DISCORD_WEBHOOK_URL is not configured (memo generated locally only).';
  }

  // Only advance director_last_review_at if webhook succeeded or no webhook URL is configured.
  // If a configured webhook failed, leave director_last_review_at unchanged so the next hourly tick retries.
  if (webhookSent || !settings.discord_webhook_url) {
    updateSettings(db, { director_last_review_at: now.toISOString() });
  }

  return {
    ok: true,
    memo,
    draft,
    stats,
    reviewUrl,
    webhookPayload,
    webhookSent,
    webhookStatus,
    webhookError,
  };
}
