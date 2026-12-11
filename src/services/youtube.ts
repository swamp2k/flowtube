import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { XMLParser } from 'fast-xml-parser';
import type { DB, YoutubeSourceRow } from '../db/index.js';
import { scoreVideo } from './bouncer.js';
import { rewritePendingTitles } from './titleRewriter.js';

const execFileAsync = promisify(execFile);

const YT_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9',
  // Generic non-personal EU consent bypass (no login/account cookies)
  Cookie: 'CONSENT=YES+cb',
};

export interface ParsedChannelInput {
  ytChannelId: string;
  name: string;
  rssUrl: string;
}

export interface YoutubeChannelSearchResult {
  ytChannelId: string;
  name: string;
  handle: string | null;
  subscribers: string | null;
  thumbnailUrl: string | null;
  description: string;
}

export interface RssVideoEntry {
  ytVideoId: string;
  title: string;
  description: string;
  thumbnailUrl: string;
  publishedAt: string;
  views: number | null;
  ratingAverage: number | null;
}

export function buildRssUrl(ytChannelId: string): string {
  return `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(ytChannelId)}`;
}

/**
 * Parse Google Takeout subscriptions.csv
 * Format: Channel Id,Channel Url,Channel Title
 */
export function parseTakeoutCsv(csvText: string): ParsedChannelInput[] {
  const lines = csvText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const results: ParsedChannelInput[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i === 0 && line.toLowerCase().startsWith('channel id')) continue;

    const fields: string[] = [];
    let current = '';
    let inQuotes = false;
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      if (ch === '"') {
        if (inQuotes && line[j + 1] === '"') {
          current += '"';
          j++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === ',' && !inQuotes) {
        fields.push(current.trim());
        current = '';
      } else {
        current += ch;
      }
    }
    fields.push(current.trim());

    const channelId = fields[0]?.trim();
    const title = fields[2]?.trim() || channelId;
    if (channelId && /^UC[\w-]{20,}$/.test(channelId) && !seen.has(channelId)) {
      seen.add(channelId);
      results.push({
        ytChannelId: channelId,
        name: title,
        rssUrl: buildRssUrl(channelId),
      });
    }
  }
  return results;
}

/**
 * Parse Quick-Grab JSON export from youtube.com/feed/channels.
 * Accepts an array of { ytChannelId?, channelId?, id?, url?, name?, title? }
 * or an object containing a `subscriptions` array.
 */
export async function parseQuickGrabJson(
  jsonText: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ parsed: ParsedChannelInput[]; failed: string[] }> {
  let raw: unknown;
  try {
    raw = JSON.parse(jsonText);
  } catch {
    throw new Error('Invalid JSON. Paste the full output from the Quick-Grab script.');
  }

  const list: unknown[] = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { subscriptions?: unknown[] }).subscriptions)
      ? (raw as { subscriptions: unknown[] }).subscriptions
      : [];

  const parsed: ParsedChannelInput[] = [];
  const failed: string[] = [];
  const seen = new Set<string>();

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const rawId =
      (typeof rec.ytChannelId === 'string' && rec.ytChannelId.trim()) ||
      (typeof rec.channelId === 'string' && rec.channelId.trim()) ||
      (typeof rec.id === 'string' && rec.id.trim()) ||
      '';
    const rawName =
      (typeof rec.name === 'string' && rec.name.trim()) ||
      (typeof rec.title === 'string' && rec.title.trim()) ||
      '';
    const rawUrl = typeof rec.url === 'string' ? rec.url.trim() : '';

    if (/^UC[\w-]{20,}$/.test(rawId)) {
      if (!seen.has(rawId)) {
        seen.add(rawId);
        parsed.push({
          ytChannelId: rawId,
          name: rawName || rawId,
          rssUrl: buildRssUrl(rawId),
        });
      }
      continue;
    }

    const fallbackInput = rawUrl || rawId;
    if (fallbackInput) {
      const resolved = await resolveChannelInput(fallbackInput, fetchFn);
      if (resolved && !seen.has(resolved.ytChannelId)) {
        seen.add(resolved.ytChannelId);
        parsed.push({
          ytChannelId: resolved.ytChannelId,
          name: rawName || resolved.name,
          rssUrl: resolved.rssUrl,
        });
      } else if (!resolved) {
        failed.push(rawName || fallbackInput);
      }
    }
  }

  return { parsed, failed };
}

/**
 * Extract video ID if the input is a YouTube video / Shorts / youtu.be URL.
 */
export function extractVideoId(input: string): string | null {
  const patterns = [
    /(?:youtube\.com\/watch\?[^\s]*v=)([\w-]{11})/,
    /(?:youtu\.be\/)([\w-]{11})/,
    /(?:youtube\.com\/shorts\/)([\w-]{11})/,
    /(?:youtube\.com\/live\/)([\w-]{11})/,
  ];
  for (const re of patterns) {
    const m = re.exec(input);
    if (m) return m[1];
  }
  return null;
}

/**
 * Resolve a pasted YouTube channel ID, channel URL, video/shorts URL, or @handle.
 */
export async function resolveChannelInput(
  rawInput: string,
  fetchFn: typeof fetch = fetch,
): Promise<ParsedChannelInput | null> {
  const input = rawInput.trim();
  if (!input) return null;

  // 1. Direct channel ID (UC...)
  if (/^UC[\w-]{20,}$/.test(input)) {
    const name = (await fetchChannelTitleFromRss(input, fetchFn)) || input;
    return { ytChannelId: input, name, rssUrl: buildRssUrl(input) };
  }

  // 2. URL containing /channel/UC... or channel_id=UC...
  const directMatch = /(?:\/channel\/|channel_id=)(UC[\w-]{20,})/.exec(input);
  if (directMatch) {
    const id = directMatch[1];
    const name = (await fetchChannelTitleFromRss(id, fetchFn)) || id;
    return { ytChannelId: id, name, rssUrl: buildRssUrl(id) };
  }

  // 3. Video / Shorts / youtu.be URL -> resolve creator's channel
  const videoId = extractVideoId(input);
  if (videoId) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      const res = await fetchFn(`https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`, {
        signal: controller.signal,
        headers: YT_HEADERS,
      });
      clearTimeout(timer);
      if (!res.ok) return null;
      const html = await res.text();
      const idMatch =
        /"channelId":"(UC[\w-]{20,})"/.exec(html) ||
        /"externalChannelId":"(UC[\w-]{20,})"/.exec(html);
      if (!idMatch) return null;
      const authorMatch =
        /"ownerChannelName":"([^"]+)"/.exec(html) || /"author":"([^"]+)"/.exec(html);
      const id = idMatch[1];
      const name = authorMatch
        ? decodeJsonEscapes(authorMatch[1])
        : (await fetchChannelTitleFromRss(id, fetchFn)) || id;
      return { ytChannelId: id, name, rssUrl: buildRssUrl(id) };
    } catch {
      return null;
    }
  }

  // 4. Handle or custom channel URL (e.g. https://www.youtube.com/@mkbhd or @mkbhd)
  let url = input;
  if (input.startsWith('@')) {
    url = `https://www.youtube.com/${input}`;
  } else if (!/^https?:\/\//i.test(input)) {
    url = `https://www.youtube.com/@${input}`;
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetchFn(url, {
      signal: controller.signal,
      headers: YT_HEADERS,
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const html = await res.text();
    const idMatch =
      /"externalId":"(UC[\w-]{20,})"/.exec(html) ||
      /<meta\s+itemprop="identifier"\s+content="(UC[\w-]{20,})"/.exec(html) ||
      /channel_id=(UC[\w-]{20,})/.exec(html);
    if (!idMatch) return null;

    const titleMatch =
      /<meta\s+property="og:title"\s+content="([^"]+)"/.exec(html) ||
      /<title>([^<]+?)\s*-\s*YouTube<\/title>/.exec(html);
    const id = idMatch[1];
    const name = titleMatch ? decodeHtmlEntities(titleMatch[1].trim()) : id;
    return { ytChannelId: id, name, rssUrl: buildRssUrl(id) };
  } catch {
    return null;
  }
}

/**
 * Search YouTube channels by name without any API key or personal cookies.
 */
export async function searchYoutubeChannels(
  query: string,
  fetchFn: typeof fetch = fetch,
): Promise<YoutubeChannelSearchResult[]> {
  const q = query.trim();
  if (!q) return [];

  const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}&sp=EgIQAg%253D%253D`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  const res = await fetchFn(url, { signal: controller.signal, headers: YT_HEADERS });
  clearTimeout(timer);
  if (!res.ok) return [];

  const html = await res.text();
  return parseChannelSearchHtml(html);
}

/**
 * Extract channelRenderer entries from YouTube search HTML (`ytInitialData`).
 */
export function parseChannelSearchHtml(html: string): YoutubeChannelSearchResult[] {
  const marker = 'var ytInitialData = ';
  const altMarker = 'window["ytInitialData"] = ';
  let idx = html.indexOf(marker);
  let startOffset = marker.length;
  if (idx === -1) {
    idx = html.indexOf(altMarker);
    startOffset = altMarker.length;
  }
  if (idx === -1) return [];

  const jsonStart = idx + startOffset;
  const scriptEnd = html.indexOf(';</script>', jsonStart);
  if (scriptEnd === -1) return [];

  let data: unknown;
  try {
    data = JSON.parse(html.slice(jsonStart, scriptEnd));
  } catch {
    return [];
  }

  const results: YoutubeChannelSearchResult[] = [];
  const seen = new Set<string>();

  function walk(node: unknown): void {
    if (!node || typeof node !== 'object' || results.length >= 12) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const rec = node as Record<string, unknown>;
    if (rec.channelRenderer && typeof rec.channelRenderer === 'object') {
      const cr = rec.channelRenderer as Record<string, unknown>;
      const channelId = typeof cr.channelId === 'string' ? cr.channelId : '';
      const titleObj = cr.title as { simpleText?: string } | undefined;
      const name = titleObj?.simpleText?.trim() || '';
      if (channelId && /^UC[\w-]{20,}$/.test(channelId) && name && !seen.has(channelId)) {
        seen.add(channelId);

        const navUrl = (
          cr.navigationEndpoint as { browseEndpoint?: { canonicalBaseUrl?: string } } | undefined
        )?.browseEndpoint?.canonicalBaseUrl;
        const handle = navUrl && navUrl.startsWith('/@') ? navUrl.slice(1) : null;

        const subObj = cr.subscriberCountText as { simpleText?: string } | undefined;
        const videoObj = cr.videoCountText as { simpleText?: string } | undefined;
        const subscribers =
          (subObj?.simpleText && !subObj.simpleText.startsWith('@') ? subObj.simpleText : null) ||
          videoObj?.simpleText ||
          null;

        const thumbs = (cr.thumbnail as { thumbnails?: Array<{ url?: string }> } | undefined)?.thumbnails;
        const rawThumb = thumbs?.[thumbs.length - 1]?.url || thumbs?.[0]?.url || null;
        const thumbnailUrl = rawThumb
          ? rawThumb.startsWith('//')
            ? `https:${rawThumb}`
            : rawThumb
          : null;

        const descRuns = (cr.descriptionSnippet as { runs?: Array<{ text?: string }> } | undefined)?.runs;
        const description = (descRuns ?? []).map((r) => r.text ?? '').join('').trim();

        results.push({
          ytChannelId: channelId,
          name,
          handle,
          subscribers,
          thumbnailUrl,
          description,
        });
      }
      return;
    }

    for (const val of Object.values(rec)) {
      if (val && typeof val === 'object') walk(val);
    }
  }

  walk(data);
  return results;
}

async function fetchChannelTitleFromRss(
  ytChannelId: string,
  fetchFn: typeof fetch = fetch,
): Promise<string | null> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetchFn(buildRssUrl(ytChannelId), { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const xml = await res.text();
    const parser = new XMLParser({ ignoreAttributes: false });
    const parsed = parser.parse(xml);
    const title = parsed?.feed?.title;
    return typeof title === 'string' && title.trim() ? title.trim() : null;
  } catch {
    return null;
  }
}

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function decodeJsonEscapes(str: string): string {
  try {
    return JSON.parse(`"${str.replace(/"/g, '\\"')}"`) as string;
  } catch {
    return str;
  }
}

/**
 * Parse a YouTube Atom RSS XML feed into structured video entries.
 */
export function parseYoutubeRssXml(xmlText: string): { channelTitle: string | null; entries: RssVideoEntry[] } {
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' });
  const parsed = parser.parse(xmlText);
  const feed = parsed?.feed;
  if (!feed) return { channelTitle: null, entries: [] };

  const channelTitle = typeof feed.title === 'string' ? feed.title.trim() : null;
  const rawEntries = feed.entry ? (Array.isArray(feed.entry) ? feed.entry : [feed.entry]) : [];

  const entries: RssVideoEntry[] = [];
  for (const e of rawEntries) {
    const videoId = typeof e['yt:videoId'] === 'string' ? e['yt:videoId'].trim() : '';
    if (!videoId) continue;

    const mediaGroup = e['media:group'] || {};
    const title = typeof e.title === 'string' ? e.title.trim() : videoId;
    const description =
      typeof mediaGroup['media:description'] === 'string'
        ? mediaGroup['media:description'].trim()
        : '';
    const thumbObj = mediaGroup['media:thumbnail'];
    const thumbnailUrl =
      (thumbObj && typeof thumbObj['@_url'] === 'string' && thumbObj['@_url']) ||
      `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
    const publishedAt =
      typeof e.published === 'string' ? new Date(e.published).toISOString() : new Date().toISOString();

    const community = mediaGroup['media:community'] || {};
    const stats = community['media:statistics'] || {};
    const star = community['media:starRating'] || {};
    const views = stats['@_views'] !== undefined ? Number(stats['@_views']) : null;
    const ratingAverage = star['@_average'] !== undefined ? Number(star['@_average']) : null;

    entries.push({
      ytVideoId: videoId,
      title,
      description,
      thumbnailUrl,
      publishedAt,
      views: Number.isFinite(views) ? views : null,
      ratingAverage: Number.isFinite(ratingAverage) ? ratingAverage : null,
    });
  }

  return { channelTitle, entries };
}

/**
 * Fetch video duration in seconds without personal cookies or YouTube Data API.
 * 1. Fast watch-page HTML lengthSeconds extraction (~200ms)
 * 2. Fallback to `yt-dlp --dump-json` if available
 */
export async function fetchVideoDurationSec(
  videoId: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ durationSec: number; isLive: boolean }> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    const res = await fetchFn(`https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`, {
      signal: controller.signal,
      headers: YT_HEADERS,
    });
    clearTimeout(timer);
    if (res.ok) {
      const html = await res.text();
      const isLive = /"isLiveNow":true/.test(html) || /"isUpcoming":true/.test(html);
      const match = /"lengthSeconds":"(\d+)"/.exec(html);
      if (match) {
        const sec = Number(match[1]);
        if (sec > 0) return { durationSec: sec, isLive };
      }
      if (isLive) return { durationSec: 0, isLive: true };
    }
  } catch {
    // fall through to yt-dlp
  }

  try {
    const { stdout } = await execFileAsync(
      'yt-dlp',
      [
        '--no-playlist',
        '--dump-json',
        '--skip-download',
        '--no-warnings',
        `https://www.youtube.com/watch?v=${videoId}`,
      ],
      { timeout: 15000 },
    );
    const meta = JSON.parse(stdout) as { duration?: number; is_live?: boolean };
    return {
      durationSec: typeof meta.duration === 'number' && meta.duration > 0 ? Math.round(meta.duration) : 600,
      isLive: Boolean(meta.is_live),
    };
  } catch {
    return { durationSec: 600, isLive: false };
  }
}

/**
 * Upsert imported YouTube sources into SQLite.
 */
export function upsertSources(db: DB, sources: ParsedChannelInput[]): { added: number; total: number } {
  const stmt = db.prepare(
    `INSERT INTO youtube_sources (yt_channel_id, name, rss_url)
     VALUES (?, ?, ?)
     ON CONFLICT(yt_channel_id) DO UPDATE SET name = excluded.name, rss_url = excluded.rss_url`,
  );
  let added = 0;
  const tx = db.transaction(() => {
    for (const s of sources) {
      const existing = db
        .prepare('SELECT id FROM youtube_sources WHERE yt_channel_id = ?')
        .get(s.ytChannelId);
      stmt.run(s.ytChannelId, s.name, s.rssUrl);
      if (!existing) added++;
    }
  });
  tx();
  return { added, total: sources.length };
}

const DORMANT_DAYS = 180;
const DORMANT_BACKOFF_DAYS = 7;

/**
 * Reliable YouTube Shorts detector:
 * 1. Short-circuits immediately when durationSec > 180 (Shorts max out at 3 minutes).
 * 2. HTTP HEAD on https://www.youtube.com/shorts/<videoId> with redirect:'manual'
 *    (200 = Short, 303/302/301 = regular video).
 * 3. Fallback to duration <= 60s (or <= 62s with #shorts tag) if HEAD fails.
 */
export async function isYoutubeShort(
  videoId: string,
  durationSec: number,
  title = '',
  fetchFn: typeof fetch = fetch,
): Promise<boolean> {
  if (durationSec > 180) return false;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetchFn(`https://www.youtube.com/shorts/${encodeURIComponent(videoId)}`, {
      method: 'HEAD',
      redirect: 'manual',
      signal: controller.signal,
      headers: YT_HEADERS,
    });
    clearTimeout(timer);
    if (res.status === 200) return true;
    if (res.status === 303 || res.status === 302 || res.status === 301) return false;
  } catch {
    // fall through to duration heuristic
  }

  if (durationSec > 0 && durationSec <= 60) return true;
  if (durationSec > 0 && durationSec <= 62 && /#shorts\b/i.test(title)) return true;
  return false;
}

/**
 * Recompute uploads_per_month, avg_duration_sec, last_upload_at, and is_dormant (>180d)
 * strictly from playable non-Short `videos` rows so Shorts-only channels don't look active.
 */
export function updateSourceHygieneMetrics(
  db: DB,
  sourceId: number,
  now: Date = new Date(),
): { uploadsPerMonth: number; avgDurationSec: number; lastUploadAt: string | null; isDormant: boolean } {
  const cachedVideos = db
    .prepare('SELECT duration_sec, published_at FROM videos WHERE youtube_source_id = ?')
    .all(sourceId) as Array<{ duration_sec: number; published_at: string }>;

  const nowMs = now.getTime();
  const ninetyDaysAgoMs = nowMs - 90 * 86400 * 1000;
  let countLast90d = 0;
  let newestMs = 0;

  for (const v of cachedVideos) {
    const ms = new Date(v.published_at).getTime();
    if (!Number.isFinite(ms)) continue;
    if (ms > newestMs) newestMs = ms;
    if (ms >= ninetyDaysAgoMs && ms <= nowMs + 86400 * 1000) countLast90d++;
  }

  const uploadsPerMonth = Math.round((countLast90d / 3) * 10) / 10;
  const avgDurationSec =
    cachedVideos.length > 0
      ? Math.round(cachedVideos.reduce((acc, v) => acc + v.duration_sec, 0) / cachedVideos.length)
      : 0;
  const lastUploadAt = newestMs > 0 ? new Date(newestMs).toISOString() : null;
  const isDormant = newestMs > 0 ? nowMs - newestMs > DORMANT_DAYS * 86400 * 1000 : false;

  db.prepare(
    `UPDATE youtube_sources
     SET uploads_per_month = ?, avg_duration_sec = ?, last_upload_at = ?, is_dormant = ?
     WHERE id = ?`,
  ).run(uploadsPerMonth, avgDurationSec, lastUploadAt, isDormant ? 1 : 0, sourceId);

  return { uploadsPerMonth, avgDurationSec, lastUploadAt, isDormant };
}

/**
 * Poll a single YouTube source's RSS feed, filter out Shorts, fetch durations & RYD scores,
 * and update subscription hygiene metrics.
 */
export async function pollSource(
  db: DB,
  source: YoutubeSourceRow,
  fetchFn: typeof fetch = fetch,
  now: Date = new Date(),
): Promise<{ fetched: number; added: number; skippedShorts: number; addedVideoIds: string[] }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  const res = await fetchFn(source.rss_url, {
    signal: controller.signal,
    headers: { 'User-Agent': 'FlowTube/1.0' },
  });
  clearTimeout(timer);
  if (!res.ok) {
    throw new Error(`RSS fetch failed for ${source.name} (${res.status})`);
  }

  const xml = await res.text();
  const { channelTitle, entries } = parseYoutubeRssXml(xml);
  if (channelTitle && channelTitle !== source.name && source.name === source.yt_channel_id) {
    db.prepare('UPDATE youtube_sources SET name = ? WHERE id = ?').run(channelTitle, source.id);
  }

  let added = 0;
  let skippedShorts = 0;
  const addedVideoIds: string[] = [];
  const existingStmt = db.prepare('SELECT yt_video_id FROM videos WHERE yt_video_id = ?');
  const insertVideo = db.prepare(
    `INSERT OR REPLACE INTO videos
      (yt_video_id, youtube_source_id, title, epg_title, description, thumbnail_url, duration_sec, published_at, ryd_ratio, like_view_ratio, bouncer_status, last_aired_at)
     VALUES (?, ?, ?, COALESCE((SELECT epg_title FROM videos WHERE yt_video_id = ?), NULL), ?, ?, ?, ?, ?, ?, ?, COALESCE((SELECT last_aired_at FROM videos WHERE yt_video_id = ?), NULL))`,
  );

  for (const entry of entries) {
    const exists = existingStmt.get(entry.ytVideoId);
    if (exists) continue;

    const { durationSec, isLive } = await fetchVideoDurationSec(entry.ytVideoId, fetchFn);
    if (isLive || durationSec <= 0) continue; // skip live streams / premieres

    // Drop YouTube Shorts at ingest so they never enter the EPG
    const short = await isYoutubeShort(entry.ytVideoId, durationSec, entry.title, fetchFn);
    if (short) {
      skippedShorts++;
      continue;
    }

    const score = await scoreVideo(db, entry.ytVideoId, null, fetchFn);
    insertVideo.run(
      entry.ytVideoId,
      source.id,
      entry.title,
      entry.ytVideoId,
      entry.description,
      entry.thumbnailUrl,
      durationSec,
      entry.publishedAt,
      score.ryd_ratio,
      score.like_view_ratio,
      score.bouncer_status,
      entry.ytVideoId,
    );
    added++;
    addedVideoIds.push(entry.ytVideoId);
  }

  updateSourceHygieneMetrics(db, source.id, now);
  db.prepare('UPDATE youtube_sources SET last_polled_at = ? WHERE id = ?').run(
    now.toISOString(),
    source.id,
  );
  return { fetched: entries.length, added, skippedShorts, addedVideoIds };
}

/**
 * Poll all enabled YouTube sources sequentially (backing off dormant >180d feeds to weekly),
 * then batch-rewrite titles for newly ingested videos on channels with rewrite_titles = 1.
 */
export async function pollAllSources(
  db: DB,
  fetchFn: typeof fetch = fetch,
  options: { force?: boolean; now?: Date } = {},
): Promise<{
  polled: number;
  added: number;
  skippedShorts: number;
  skippedDormant: number;
  titlesRewritten: number;
  errors: string[];
}> {
  const now = options.now ?? new Date();
  const sources = db
    .prepare('SELECT * FROM youtube_sources WHERE enabled = 1')
    .all() as YoutubeSourceRow[];

  let polled = 0;
  let added = 0;
  let skippedShorts = 0;
  let skippedDormant = 0;
  const allAddedIds: string[] = [];
  const errors: string[] = [];

  for (const source of sources) {
    // Back off dormant feeds (>180d without uploads) so we don't poll dead feeds daily
    if (!options.force && source.is_dormant && source.last_polled_at) {
      const lastPollMs = new Date(
        source.last_polled_at.endsWith('Z') ? source.last_polled_at : `${source.last_polled_at}Z`,
      ).getTime();
      if (Number.isFinite(lastPollMs) && now.getTime() - lastPollMs < DORMANT_BACKOFF_DAYS * 86400 * 1000) {
        skippedDormant++;
        continue;
      }
    }

    try {
      const res = await pollSource(db, source, fetchFn, now);
      polled++;
      added += res.added;
      skippedShorts += res.skippedShorts;
      allAddedIds.push(...res.addedVideoIds);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  let titlesRewritten = 0;
  if (allAddedIds.length > 0) {
    const rw = await rewritePendingTitles(db, { videoIds: allAddedIds, fetchFn });
    titlesRewritten = rw.rewritten;
    errors.push(...rw.errors);
  }

  return { polled, added, skippedShorts, skippedDormant, titlesRewritten, errors };
}

export interface PruneShortsResult {
  scanned: number;
  pruned: number;
  affectedSources: number;
  prunedVideoIds: string[];
}

/**
 * Scan existing cached `videos` rows for legacy YouTube Shorts that were ingested before
 * Shorts filtering was added, delete them from `videos` and future `schedule_slots`, and
 * recompute source hygiene metrics.
 */
export async function pruneLegacyShorts(
  db: DB,
  options: {
    verifyBorderline?: boolean;
    fetchFn?: typeof fetch;
    now?: Date;
  } = {},
): Promise<PruneShortsResult> {
  const now = options.now ?? new Date();
  const fetchFn = options.fetchFn ?? fetch;
  const verifyBorderline = options.verifyBorderline ?? true;

  const candidates = db
    .prepare(
      `SELECT yt_video_id, youtube_source_id, title, description, duration_sec
       FROM videos
       WHERE duration_sec <= 180`,
    )
    .all() as Array<{
    yt_video_id: string;
    youtube_source_id: number;
    title: string;
    description: string | null;
    duration_sec: number;
  }>;

  const toDelete: Array<{ yt_video_id: string; youtube_source_id: number }> = [];

  for (const row of candidates) {
    const hasShortTag = /#shorts?\b/i.test(`${row.title} ${row.description ?? ''}`);
    if (row.duration_sec <= 65 || hasShortTag) {
      toDelete.push({ yt_video_id: row.yt_video_id, youtube_source_id: row.youtube_source_id });
      continue;
    }

    if (verifyBorderline) {
      const confirmed = await isYoutubeShort(row.yt_video_id, row.duration_sec, row.title, fetchFn);
      if (confirmed) {
        toDelete.push({ yt_video_id: row.yt_video_id, youtube_source_id: row.youtube_source_id });
      }
    }
  }

  const affectedSourceIds = new Set<number>();
  if (toDelete.length > 0) {
    const deleteVideoStmt = db.prepare('DELETE FROM videos WHERE yt_video_id = ?');
    const deleteFutureSlotStmt = db.prepare(
      `DELETE FROM schedule_slots
       WHERE item_type = 'youtube' AND external_id = ? AND end_time > ?`,
    );
    const nowIso = now.toISOString();

    const tx = db.transaction(() => {
      for (const item of toDelete) {
        deleteVideoStmt.run(item.yt_video_id);
        deleteFutureSlotStmt.run(item.yt_video_id, nowIso);
        affectedSourceIds.add(item.youtube_source_id);
      }
    });
    tx();

    for (const sid of affectedSourceIds) {
      updateSourceHygieneMetrics(db, sid, now);
    }
  }

  return {
    scanned: candidates.length,
    pruned: toDelete.length,
    affectedSources: affectedSourceIds.size,
    prunedVideoIds: toDelete.map((d) => d.yt_video_id),
  };
}
