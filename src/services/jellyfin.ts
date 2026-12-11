import type { DB } from '../db/index.js';
import { getSettings } from './settings.js';

export interface JellyfinLibrary {
  id: string;
  name: string;
  collectionType?: string;
}

export interface JellyfinPlaylist {
  id: string;
  name: string;
}

export interface JellyfinMovieItem {
  id: string;
  title: string;
  description: string;
  durationSec: number;
  thumbnailUrl: string;
}

function getJellyfinAuth(db: DB): { url: string; apiKey: string } | null {
  const settings = getSettings(db);
  if (!settings.jellyfin_url || !settings.jellyfin_api_key) return null;
  return { url: settings.jellyfin_url, apiKey: settings.jellyfin_api_key };
}

function jellyfinHeaders(apiKey: string): Record<string, string> {
  return {
    'X-Emby-Token': apiKey,
    Accept: 'application/json',
  };
}

export async function testJellyfinConnection(
  url: string,
  apiKey: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ ok: boolean; serverName?: string; version?: string; error?: string }> {
  const base = url.replace(/\/+$/, '');
  if (!base || !apiKey) return { ok: false, error: 'Jellyfin URL and API key are required.' };
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetchFn(`${base}/System/Info`, {
      signal: controller.signal,
      headers: jellyfinHeaders(apiKey),
    });
    clearTimeout(timer);
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const data = (await res.json()) as { ServerName?: string; Version?: string };
    return { ok: true, serverName: data.ServerName, version: data.Version };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function listJellyfinLibraries(
  db: DB,
  fetchFn: typeof fetch = fetch,
): Promise<JellyfinLibrary[]> {
  const auth = getJellyfinAuth(db);
  if (!auth) return [];
  try {
    const res = await fetchFn(`${auth.url}/Library/VirtualFolders`, {
      headers: jellyfinHeaders(auth.apiKey),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as Array<{
      ItemId?: string;
      Name?: string;
      CollectionType?: string;
    }>;
    return data
      .filter((d) => d.ItemId && d.Name)
      .map((d) => ({ id: d.ItemId!, name: d.Name!, collectionType: d.CollectionType }));
  } catch {
    return [];
  }
}

export async function listJellyfinGenres(
  db: DB,
  libraryId?: string,
  fetchFn: typeof fetch = fetch,
): Promise<string[]> {
  const auth = getJellyfinAuth(db);
  if (!auth) return [];
  try {
    const qs = new URLSearchParams({ Recursive: 'true', IncludeItemTypes: 'Movie' });
    if (libraryId) qs.set('ParentId', libraryId);
    const res = await fetchFn(`${auth.url}/Genres?${qs.toString()}`, {
      headers: jellyfinHeaders(auth.apiKey),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { Items?: Array<{ Name?: string }> };
    return (data.Items ?? []).map((i) => i.Name!).filter(Boolean);
  } catch {
    return [];
  }
}

export async function listJellyfinPlaylists(
  db: DB,
  fetchFn: typeof fetch = fetch,
): Promise<JellyfinPlaylist[]> {
  const auth = getJellyfinAuth(db);
  if (!auth) return [];
  try {
    const qs = new URLSearchParams({ Recursive: 'true', IncludeItemTypes: 'Playlist' });
    const res = await fetchFn(`${auth.url}/Items?${qs.toString()}`, {
      headers: jellyfinHeaders(auth.apiKey),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { Items?: Array<{ Id?: string; Name?: string }> };
    return (data.Items ?? [])
      .filter((i) => i.Id && i.Name)
      .map((i) => ({ id: i.Id!, name: i.Name! }));
  } catch {
    return [];
  }
}

export async function fetchJellyfinMoviesByLibraryGenre(
  db: DB,
  libraryId: string,
  genre: string,
  fetchFn: typeof fetch = fetch,
  options: { mediaType?: 'movie' | 'episode'; limit?: number } = {},
): Promise<JellyfinMovieItem[]> {
  const auth = getJellyfinAuth(db);
  if (!auth) return [];
  try {
    const includeType = options.mediaType === 'episode' ? 'Episode' : 'Movie';
    const limit = Math.max(1, Math.min(options.limit ?? 25, 150));
    const qs = new URLSearchParams({
      Recursive: 'true',
      IncludeItemTypes: includeType,
      Fields: 'Overview,RunTimeTicks,SeriesName,ParentIndexNumber,IndexNumber',
      SortBy: 'Random',
      Limit: String(limit),
    });
    if (libraryId) qs.set('ParentId', libraryId);
    if (genre) qs.set('Genres', genre);

    const res = await fetchFn(`${auth.url}/Items?${qs.toString()}`, {
      headers: jellyfinHeaders(auth.apiKey),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      Items?: Array<{
        Id?: string;
        Name?: string;
        SeriesName?: string;
        ParentIndexNumber?: number;
        IndexNumber?: number;
        Overview?: string;
        RunTimeTicks?: number;
      }>;
    };
    return (data.Items ?? [])
      .filter((i) => i.Id && i.Name && i.RunTimeTicks && i.RunTimeTicks > 0)
      .map((i) => {
        let title = i.Name!;
        if (includeType === 'Episode' && i.SeriesName) {
          const s = i.ParentIndexNumber !== undefined ? `S${String(i.ParentIndexNumber).padStart(2, '0')}` : '';
          const e = i.IndexNumber !== undefined ? `E${String(i.IndexNumber).padStart(2, '0')}` : '';
          const code = s || e ? ` ${s}${e}` : '';
          title = `${i.SeriesName}${code} — ${i.Name}`;
        }
        return {
          id: i.Id!,
          title,
          description: i.Overview ?? '',
          durationSec: Math.max(60, Math.round(i.RunTimeTicks! / 10_000_000)),
          thumbnailUrl: `${auth.url}/Items/${i.Id}/Images/Primary?api_key=${encodeURIComponent(auth.apiKey)}`,
        };
      });
  } catch {
    return [];
  }
}

export async function fetchJellyfinPlaylistItems(
  db: DB,
  playlistId: string,
  fetchFn: typeof fetch = fetch,
): Promise<JellyfinMovieItem[]> {
  const auth = getJellyfinAuth(db);
  if (!auth || !playlistId) return [];
  try {
    const qs = new URLSearchParams({ Fields: 'Overview,RunTimeTicks' });
    const res = await fetchFn(`${auth.url}/Playlists/${encodeURIComponent(playlistId)}/Items?${qs.toString()}`, {
      headers: jellyfinHeaders(auth.apiKey),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      Items?: Array<{ Id?: string; Name?: string; Overview?: string; RunTimeTicks?: number }>;
    };
    return (data.Items ?? [])
      .filter((i) => i.Id && i.Name && i.RunTimeTicks && i.RunTimeTicks > 0)
      .map((i) => ({
        id: i.Id!,
        title: i.Name!,
        description: i.Overview ?? '',
        durationSec: Math.max(60, Math.round(i.RunTimeTicks! / 10_000_000)),
        thumbnailUrl: `${auth.url}/Items/${i.Id}/Images/Primary?api_key=${encodeURIComponent(auth.apiKey)}`,
      }));
  } catch {
    return [];
  }
}

export function buildJellyfinStreamUrl(db: DB, itemId: string): string | null {
  const auth = getJellyfinAuth(db);
  if (!auth) return null;
  return `${auth.url}/Videos/${encodeURIComponent(itemId)}/stream?static=true&api_key=${encodeURIComponent(auth.apiKey)}`;
}
