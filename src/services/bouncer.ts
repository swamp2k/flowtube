import type { DB } from '../db/index.js';
import { getSettings, type VoteBouncerAction } from './settings.js';

export interface RydResponse {
  id: string;
  likes: number;
  dislikes: number;
  viewCount: number;
  rating: number;
}

export interface VideoScore {
  ryd_ratio: number | null;
  like_view_ratio: number | null;
  bouncer_status: 'ok' | 'graveyard' | 'blocked';
}

const DEFAULT_FALLBACK_LIKE_VIEW_THRESHOLD = 0.02; // 2% likes/views

/**
 * Evaluate a video's bouncer_status given RYD ratio, fallback like/view ratio,
 * and current bouncer settings.
 */
export function evaluateBouncerStatus(
  rydRatio: number | null,
  likeViewRatio: number | null,
  minRatio: number,
  action: VoteBouncerAction,
): 'ok' | 'graveyard' | 'blocked' {
  if (action === 'allow') return 'ok';

  let passes = true;
  if (rydRatio !== null && !Number.isNaN(rydRatio)) {
    passes = rydRatio >= minRatio;
  } else if (likeViewRatio !== null && !Number.isNaN(likeViewRatio)) {
    // Scale fallback threshold gently with minRatio (at 0.75 -> ~0.02)
    const fallbackThreshold = DEFAULT_FALLBACK_LIKE_VIEW_THRESHOLD * (minRatio / 0.75);
    passes = likeViewRatio >= fallbackThreshold;
  }

  if (passes) return 'ok';
  return action === 'block' ? 'blocked' : 'graveyard';
}

/**
 * Fetch crowdsourced likes/dislikes from the Return YouTube Dislike (RYD) API.
 * Never throws; returns null on timeout or network error.
 */
export async function fetchRydVotes(
  videoId: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ rydRatio: number | null; likeViewRatio: number | null }> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetchFn(
      `https://returnyoutubedislikeapi.com/votes?videoId=${encodeURIComponent(videoId)}`,
      {
        signal: controller.signal,
        headers: { 'User-Agent': 'FlowTube/1.0' },
      },
    );
    clearTimeout(timer);
    if (!res.ok) return { rydRatio: null, likeViewRatio: null };
    const data = (await res.json()) as Partial<RydResponse>;
    const likes = typeof data.likes === 'number' ? data.likes : 0;
    const dislikes = typeof data.dislikes === 'number' ? data.dislikes : 0;
    const views = typeof data.viewCount === 'number' ? data.viewCount : 0;

    const rydRatio = likes + dislikes > 0 ? likes / (likes + dislikes) : null;
    const likeViewRatio = views > 0 && likes > 0 ? likes / views : null;
    return { rydRatio, likeViewRatio };
  } catch {
    return { rydRatio: null, likeViewRatio: null };
  }
}

/**
 * Score a single video via RYD API (with optional RSS/metadata fallback like/view ratio).
 */
export async function scoreVideo(
  db: DB,
  videoId: string,
  fallbackLikeViewRatio: number | null = null,
  fetchFn: typeof fetch = fetch,
): Promise<VideoScore> {
  const settings = getSettings(db);
  const ryd = await fetchRydVotes(videoId, fetchFn);
  const likeViewRatio = ryd.likeViewRatio ?? fallbackLikeViewRatio;
  const bouncerStatus = evaluateBouncerStatus(
    ryd.rydRatio,
    likeViewRatio,
    settings.vote_bouncer_min_ratio,
    settings.vote_bouncer_action,
  );
  return {
    ryd_ratio: ryd.rydRatio,
    like_view_ratio: likeViewRatio,
    bouncer_status: bouncerStatus,
  };
}

/**
 * Re-evaluate bouncer_status for all cached videos after Vote Bouncer settings change.
 */
export function reevaluateAllVideos(db: DB): number {
  const settings = getSettings(db);
  const rows = db
    .prepare('SELECT yt_video_id, ryd_ratio, like_view_ratio FROM videos')
    .all() as Array<{
    yt_video_id: string;
    ryd_ratio: number | null;
    like_view_ratio: number | null;
  }>;

  const update = db.prepare('UPDATE videos SET bouncer_status = ? WHERE yt_video_id = ?');
  const tx = db.transaction(() => {
    for (const row of rows) {
      const status = evaluateBouncerStatus(
        row.ryd_ratio,
        row.like_view_ratio,
        settings.vote_bouncer_min_ratio,
        settings.vote_bouncer_action,
      );
      update.run(status, row.yt_video_id);
    }
  });
  tx();
  return rows.length;
}
