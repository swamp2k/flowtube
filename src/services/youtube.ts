import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { XMLParser } from 'fast-xml-parser';
import type { DB, YoutubeSourceRow } from '../db/index.js';
import { scoreVideo } from './bouncer.js';

const execFileAsync = promisify(execFile);

export interface ParsedChannelInput {
  ytChannelId: string;
  name: string;
  rssUrl: string;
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

    // Basic CSV split supporting quoted fields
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
 * Parse YouTube OPML subscription export
 */
export function parseOpml(opmlText: string): ParsedChannelInput[] {
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' });
  const doc = parser.parse(opmlText);
  const results: ParsedChannelInput[] = [];
  const seen = new Set<string>();

  function walk(node: unknown): void {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const rec = node as Record<string, unknown>;
    const xmlUrl = typeof rec['@_xmlUrl'] === 'string' ? rec['@_xmlUrl'] : '';
    const title =
      (typeof rec['@_title'] === 'string' && rec['@_title']) ||
      (typeof rec['@_text'] === 'string' && rec['@_text']) ||
      '';
    if (xmlUrl) {
      const match = /channel_id=(UC[\w-]{20,})/.exec(xmlUrl);
      if (match && !seen.has(match[1])) {
        seen.add(match[1]);
        results.push({
          ytChannelId: match[1],
          name: title || match[1],
          rssUrl: buildRssUrl(match[1]),
        });
      }
    }
    if (rec.outline) walk(rec.outline);
    if (rec.body) walk(rec.body);
    if (rec.opml) walk(rec.opml);
  }

  walk(doc);
  return results;
}

/**
 * Resolve a pasted YouTube channel ID, channel URL, RSS URL, or @handle URL.
 */
export async function resolveChannelInput(
  rawInput: string,
  fetchFn: typeof fetch = fetch,
): Promise<ParsedChannelInput | null> {
  const input = rawInput.trim();
  if (!input) return null;

  // Direct channel ID (UC...)
  if (/^UC[\w-]{20,}$/.test(input)) {
    const name = (await fetchChannelTitleFromRss(input, fetchFn)) || input;
    return { ytChannelId: input, name, rssUrl: buildRssUrl(input) };
  }

  // URL containing /channel/UC... or channel_id=UC...
  const directMatch = /(?:\/channel\/|channel_id=)(UC[\w-]{20,})/.exec(input);
  if (directMatch) {
    const id = directMatch[1];
    const name = (await fetchChannelTitleFromRss(id, fetchFn)) || id;
    return { ytChannelId: id, name, rssUrl: buildRssUrl(id) };
  }

  // Handle or custom URL (e.g., https://www.youtube.com/@mkbhd or @mkbhd)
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
      headers: {
        'User-Agent':
          'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9',
      },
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
      headers: {
        'User-Agent':
          'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9',
      },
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

/**
 * Poll a single YouTube source's RSS feed, fetch durations & RYD scores for new videos.
 */
export async function pollSource(
  db: DB,
  source: YoutubeSourceRow,
  fetchFn: typeof fetch = fetch,
): Promise<{ fetched: number; added: number }> {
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
  const existingStmt = db.prepare('SELECT yt_video_id FROM videos WHERE yt_video_id = ?');
  const insertVideo = db.prepare(
    `INSERT OR REPLACE INTO videos
      (yt_video_id, youtube_source_id, title, description, thumbnail_url, duration_sec, published_at, ryd_ratio, like_view_ratio, bouncer_status, last_aired_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE((SELECT last_aired_at FROM videos WHERE yt_video_id = ?), NULL))`,
  );

  for (const entry of entries) {
    const exists = existingStmt.get(entry.ytVideoId);
    if (exists) continue;

    const { durationSec, isLive } = await fetchVideoDurationSec(entry.ytVideoId, fetchFn);
    if (isLive || durationSec <= 0) continue; // skip live streams / premieres

    const score = await scoreVideo(db, entry.ytVideoId, null, fetchFn);
    insertVideo.run(
      entry.ytVideoId,
      source.id,
      entry.title,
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
  }

  db.prepare('UPDATE youtube_sources SET last_polled_at = CURRENT_TIMESTAMP WHERE id = ?').run(source.id);
  return { fetched: entries.length, added };
}

/**
 * Poll all enabled YouTube sources sequentially (gentle on YouTube & RYD API).
 */
export async function pollAllSources(
  db: DB,
  fetchFn: typeof fetch = fetch,
): Promise<{ polled: number; added: number; errors: string[] }> {
  const sources = db
    .prepare('SELECT * FROM youtube_sources WHERE enabled = 1')
    .all() as YoutubeSourceRow[];

  let polled = 0;
  let added = 0;
  const errors: string[] = [];

  for (const source of sources) {
    try {
      const res = await pollSource(db, source, fetchFn);
      polled++;
      added += res.added;
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  return { polled, added, errors };
}
