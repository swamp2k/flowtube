import type { DB } from '../db/index.js';
import { getSettings } from './settings.js';

export interface PlexLibrary {
  id: string;
  name: string;
  type: string;
}

export interface PlexPlaylist {
  id: string;
  name: string;
}

export interface PlexMovieItem {
  id: string; // ratingKey
  title: string;
  description: string;
  durationSec: number;
  thumbnailUrl: string;
}

function getPlexAuth(db: DB): { url: string; token: string } | null {
  const settings = getSettings(db);
  if (!settings.plex_url || !settings.plex_token) return null;
  return { url: settings.plex_url, token: settings.plex_token };
}

function plexHeaders(token: string): Record<string, string> {
  return {
    'X-Plex-Token': token,
    Accept: 'application/json',
  };
}

export async function testPlexConnection(
  url: string,
  token: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ ok: boolean; serverName?: string; version?: string; error?: string }> {
  const base = url.replace(/\/+$/, '');
  if (!base || !token) return { ok: false, error: 'Plex URL and X-Plex-Token are required.' };
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetchFn(`${base}/`, {
      signal: controller.signal,
      headers: plexHeaders(token),
    });
    clearTimeout(timer);
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const data = (await res.json()) as {
      MediaContainer?: { friendlyName?: string; version?: string };
    };
    return {
      ok: true,
      serverName: data.MediaContainer?.friendlyName,
      version: data.MediaContainer?.version,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function listPlexLibraries(
  db: DB,
  fetchFn: typeof fetch = fetch,
): Promise<PlexLibrary[]> {
  const auth = getPlexAuth(db);
  if (!auth) return [];
  try {
    const res = await fetchFn(`${auth.url}/library/sections`, {
      headers: plexHeaders(auth.token),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      MediaContainer?: { Directory?: Array<{ key?: string; title?: string; type?: string }> };
    };
    return (data.MediaContainer?.Directory ?? [])
      .filter((d) => d.key && d.title && (d.type === 'movie' || d.type === 'show'))
      .map((d) => ({ id: d.key!, name: d.title!, type: d.type ?? 'movie' }));
  } catch {
    return [];
  }
}

export async function listPlexGenres(
  db: DB,
  libraryId?: string,
  fetchFn: typeof fetch = fetch,
): Promise<string[]> {
  const auth = getPlexAuth(db);
  if (!auth) return [];
  try {
    let sectionIds: string[] = [];
    if (libraryId) {
      sectionIds = [libraryId];
    } else {
      const libs = await listPlexLibraries(db, fetchFn);
      sectionIds = libs.filter((l) => l.type === 'movie').map((l) => l.id);
    }

    const genres = new Set<string>();
    for (const sid of sectionIds) {
      const res = await fetchFn(`${auth.url}/library/sections/${encodeURIComponent(sid)}/genre`, {
        headers: plexHeaders(auth.token),
      });
      if (!res.ok) continue;
      const data = (await res.json()) as {
        MediaContainer?: { Directory?: Array<{ title?: string }> };
      };
      for (const d of data.MediaContainer?.Directory ?? []) {
        if (d.title) genres.add(d.title);
      }
    }
    return [...genres].sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

export async function listPlexPlaylists(
  db: DB,
  fetchFn: typeof fetch = fetch,
): Promise<PlexPlaylist[]> {
  const auth = getPlexAuth(db);
  if (!auth) return [];
  try {
    const res = await fetchFn(`${auth.url}/playlists?playlistType=video`, {
      headers: plexHeaders(auth.token),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      MediaContainer?: { Metadata?: Array<{ ratingKey?: string; title?: string }> };
    };
    return (data.MediaContainer?.Metadata ?? [])
      .filter((p) => p.ratingKey && p.title)
      .map((p) => ({ id: p.ratingKey!, name: p.title! }));
  } catch {
    return [];
  }
}

export interface PlexStreamItem {
  streamType?: number;
  codec?: string;
  key?: string;
  forced?: boolean;
  languageCode?: string;
  languageTag?: string;
  language?: string;
  default?: boolean;
  selected?: boolean;
}

interface PlexMetadataItem {
  ratingKey?: string;
  title?: string;
  grandparentTitle?: string;
  parentIndex?: number;
  index?: number;
  type?: string;
  summary?: string;
  duration?: number;
  thumb?: string;
  grandparentThumb?: string;
  Genre?: Array<{ tag?: string }>;
  Media?: Array<{ Part?: Array<{ key?: string; Stream?: PlexStreamItem[] }> }>;
}

export interface PlexResolvedStream {
  url: string;
  audioStreamIndex?: number;
  streams?: PlexStreamItem[];
  plexBaseUrl?: string;
  plexToken?: string;
}

function formatPlexTitle(item: PlexMetadataItem): string {
  if (item.type === 'episode' && item.grandparentTitle) {
    const s = item.parentIndex !== undefined ? `S${String(item.parentIndex).padStart(2, '0')}` : '';
    const e = item.index !== undefined ? `E${String(item.index).padStart(2, '0')}` : '';
    const code = s || e ? ` ${s}${e}` : '';
    return `${item.grandparentTitle}${code} — ${item.title ?? ''}`.trim();
  }
  return item.title ?? '';
}

function mapPlexItems(
  items: PlexMetadataItem[],
  auth: { url: string; token: string },
): PlexMovieItem[] {
  return items
    .filter((i) => i.ratingKey && i.title && i.duration && i.duration > 0)
    .map((i) => {
      const thumbPath = i.thumb || i.grandparentThumb;
      return {
        id: i.ratingKey!,
        title: formatPlexTitle(i),
        description: i.summary ?? '',
        durationSec: Math.max(60, Math.round(i.duration! / 1000)),
        thumbnailUrl: thumbPath
          ? `${auth.url}${thumbPath}?X-Plex-Token=${encodeURIComponent(auth.token)}`
          : '',
      };
    });
}

export async function fetchPlexMoviesByLibraryGenre(
  db: DB,
  libraryId: string,
  genre: string,
  fetchFn: typeof fetch = fetch,
  options: { mediaType?: 'movie' | 'episode'; limit?: number; audioLanguage?: string } = {},
): Promise<PlexMovieItem[]> {
  const auth = getPlexAuth(db);
  if (!auth) return [];
  try {
    let targetLibraryId = libraryId;
    let detectedType: 'movie' | 'episode' | undefined = options.mediaType;
    const libs = await listPlexLibraries(db, fetchFn);
    if (!targetLibraryId) {
      const preferred =
        detectedType === 'episode'
          ? libs.find((l) => l.type === 'show')
          : libs.find((l) => l.type === 'movie');
      targetLibraryId = preferred?.id ?? libs[0]?.id ?? '';
    }
    if (!targetLibraryId) return [];
    if (!detectedType) {
      const matchedLib = libs.find((l) => l.id === targetLibraryId);
      detectedType = matchedLib?.type === 'show' ? 'episode' : 'movie';
    }

    const plexType = detectedType === 'episode' ? '4' : '1';
    const limit = Math.max(1, Math.min(options.limit ?? 25, 150));

    // Resolve genre key if a genre name was supplied
    const qs = new URLSearchParams({ type: plexType, sort: 'random' });
    const audioLanguage = options.audioLanguage === undefined ? 'eng' : options.audioLanguage.trim();
    if (audioLanguage) {
      qs.set('audioLanguage', audioLanguage);
    }
    if (genre) {
      const genreRes = await fetchFn(
        `${auth.url}/library/sections/${encodeURIComponent(targetLibraryId)}/genre`,
        { headers: plexHeaders(auth.token) },
      );
      if (genreRes.ok) {
        const gData = (await genreRes.json()) as {
          MediaContainer?: { Directory?: Array<{ key?: string; title?: string }> };
        };
        const match = (gData.MediaContainer?.Directory ?? []).find(
          (d) => d.title?.toLowerCase() === genre.toLowerCase() || d.key === genre,
        );
        if (match?.key) {
          qs.set(detectedType === 'episode' ? 'show.genre' : 'genre', match.key);
        }
      }
    }

    const res = await fetchFn(
      `${auth.url}/library/sections/${encodeURIComponent(targetLibraryId)}/all?${qs.toString()}`,
      { headers: plexHeaders(auth.token) },
    );
    if (!res.ok) return [];
    const data = (await res.json()) as { MediaContainer?: { Metadata?: PlexMetadataItem[] } };
    let items = data.MediaContainer?.Metadata ?? [];

    // If genre key lookup didn't filter server-side, filter client-side by Genre tag
    if (genre && !qs.has('genre') && !qs.has('show.genre')) {
      const lower = genre.toLowerCase();
      items = items.filter((m) => (m.Genre ?? []).some((g) => g.tag?.toLowerCase() === lower));
    }

    return mapPlexItems(items.slice(0, limit), auth);
  } catch {
    return [];
  }
}

export async function fetchPlexPlaylistItems(
  db: DB,
  playlistId: string,
  fetchFn: typeof fetch = fetch,
): Promise<PlexMovieItem[]> {
  const auth = getPlexAuth(db);
  if (!auth || !playlistId) return [];
  try {
    const res = await fetchFn(`${auth.url}/playlists/${encodeURIComponent(playlistId)}/items`, {
      headers: plexHeaders(auth.token),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { MediaContainer?: { Metadata?: PlexMetadataItem[] } };
    return mapPlexItems(data.MediaContainer?.Metadata ?? [], auth);
  } catch {
    return [];
  }
}

/**
 * Pick the 0-based audio track index for English when a Plex file has multiple audio streams
 * (e.g. dual-audio Spanish/Japanese + English MKVs). Returns undefined when there is only one
 * audio track or no English track is tagged so ffmpeg uses its default mapping.
 */
export function findPreferredEnglishAudioIndex(streams?: PlexStreamItem[]): number | undefined {
  if (!streams || streams.length === 0) return undefined;
  const audioStreams = streams.filter((s) => s.streamType === 2);
  if (audioStreams.length <= 1) return undefined;
  const idx = audioStreams.findIndex((s) => {
    const code = (s.languageCode ?? '').toLowerCase();
    const tag = (s.languageTag ?? '').toLowerCase();
    const lang = (s.language ?? '').toLowerCase();
    return code === 'eng' || tag === 'en' || tag.startsWith('en-') || lang === 'english';
  });
  return idx >= 0 ? idx : undefined;
}

/**
 * Resolve direct original-file stream URL + preferred English audio track index for a Plex item.
 */
export async function resolvePlexStreamInfo(
  db: DB,
  ratingKey: string,
  fetchFn: typeof fetch = fetch,
): Promise<PlexResolvedStream | null> {
  const auth = getPlexAuth(db);
  if (!auth || !ratingKey) return null;
  try {
    const res = await fetchFn(`${auth.url}/library/metadata/${encodeURIComponent(ratingKey)}`, {
      headers: plexHeaders(auth.token),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { MediaContainer?: { Metadata?: PlexMetadataItem[] } };
    const part = data.MediaContainer?.Metadata?.[0]?.Media?.[0]?.Part?.[0];
    if (!part?.key) return null;
    return {
      url: `${auth.url}${part.key}?X-Plex-Token=${encodeURIComponent(auth.token)}`,
      audioStreamIndex: findPreferredEnglishAudioIndex(part.Stream),
      streams: part.Stream,
      plexBaseUrl: auth.url,
      plexToken: auth.token,
    };
  } catch {
    return null;
  }
}

/**
 * Resolve direct original-file stream URL for a Plex item by ratingKey.
 */
export async function resolvePlexStreamUrl(
  db: DB,
  ratingKey: string,
  fetchFn: typeof fetch = fetch,
): Promise<string | null> {
  const info = await resolvePlexStreamInfo(db, ratingKey, fetchFn);
  return info?.url ?? null;
}
