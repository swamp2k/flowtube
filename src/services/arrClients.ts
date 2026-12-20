export interface ArrIndexer {
  id: number;
  name: string;
  protocol: string;
  priority: number;
  enableRss: boolean;
  enableAutomaticSearch: boolean;
  enableInteractiveSearch: boolean;
  likelyPrivate: boolean;
}

export interface ArrRootFolder {
  id: number;
  path: string;
  freeSpace?: number;
}

export interface ArrQualityProfile {
  id: number;
  name: string;
}

export interface SonarrSeasonInfo {
  seasonNumber: number;
  monitored: boolean;
  statistics?: {
    episodeFileCount?: number;
    episodeCount?: number;
    totalEpisodeCount?: number;
    sizeOnDisk?: number;
    percentOfEpisodes?: number;
  };
}

export interface SonarrSeries {
  id?: number;
  title: string;
  year?: number;
  tvdbId: number;
  titleSlug?: string;
  overview?: string;
  monitored?: boolean;
  qualityProfileId?: number;
  rootFolderPath?: string;
  seasonFolder?: boolean;
  tags?: number[];
  seasons: SonarrSeasonInfo[];
  statistics?: {
    seasonCount?: number;
    episodeFileCount?: number;
    episodeCount?: number;
    totalEpisodeCount?: number;
    sizeOnDisk?: number;
  };
}

export interface RadarrMovie {
  id?: number;
  title: string;
  year?: number;
  tmdbId: number;
  titleSlug?: string;
  overview?: string;
  monitored?: boolean;
  hasFile?: boolean;
  sizeOnDisk?: number;
  qualityProfileId?: number;
  rootFolderPath?: string;
  tags?: number[];
}

export interface ArrRelease {
  guid: string;
  title: string;
  indexerId: number;
  indexer?: string;
  size: number;
  seeders?: number;
  leechers?: number;
  protocol?: string;
  rejected?: boolean;
  rejections?: string[];
  fullSeason?: boolean;
  seasonNumber?: number;
  episodeNumbers?: number[];
}

export interface ArrQueueItem {
  id: number;
  seriesId?: number;
  movieId?: number;
  title?: string;
  status?: string;
  trackedDownloadStatus?: string;
  trackedDownloadState?: string;
  size?: number;
  sizeleft?: number;
  errorMessage?: string;
}

export interface CopyarrStatusSummary {
  reachable: boolean;
  scanning: boolean;
  queueJobs: number;
  doneJobs: number;
  error?: string;
}

export interface CopyarrJob {
  id: number;
  rule_id?: string;
  kind?: string;
  display_name?: string;
  rel_root?: string;
  state: string; // 'queued' | 'running' | 'done' | 'failed' | 'cancelled'
  total_bytes?: number;
  completed_at?: string;
  last_error?: string;
}

const KNOWN_PRIVATE_TRACKER_PATTERNS = [
  /iptorrents/i,
  /\bipt\b/i,
  /superbits/i,
  /torrentleech/i,
  /filelist/i,
  /alpharatio/i,
  /beyondhd/i,
  /passthepopcorn/i,
  /\bptp\b/i,
  /broadcasthenet/i,
  /\bbtn\b/i,
  /hdbits/i,
  /privatehd/i,
  /danishbytes/i,
  /nordicbits/i,
  /fearnopeer/i,
  /seedpool/i,
  /redacted/i,
  /orpheus/i,
  /morethantv/i,
  /nebulance/i,
  /aither/i,
  /blutopia/i,
  /avistaz/i,
  /cinemaz/i,
  /emp(?:orium)?/i,
];

export const FLOWTUBE_ARR_TAG = 'flowtube-director';

export function isLikelyPrivateIndexer(name: string): boolean {
  return KNOWN_PRIVATE_TRACKER_PATTERNS.some((re) => re.test(name));
}

export function parseAllowedIndexerIds(raw: string | null | undefined): number[] {
  if (!raw || !raw.trim()) return [];
  const ids = raw
    .split(/[,\s]+/)
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  return [...new Set(ids)];
}

function arrHeaders(apiKey: string, hasJsonBody = false): Record<string, string> {
  const h: Record<string, string> = {
    'X-Api-Key': apiKey,
    Accept: 'application/json',
  };
  if (hasJsonBody) h['Content-Type'] = 'application/json';
  return h;
}

async function arrFetchJson<T>(
  baseUrl: string,
  apiKey: string,
  apiPath: string,
  init: RequestInit = {},
  fetchFn: typeof fetch = fetch,
  timeoutMs = 15_000,
): Promise<T> {
  const base = baseUrl.trim().replace(/\/+$/, '');
  if (!base || !apiKey.trim()) {
    throw new Error('URL and API key are required');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(`${base}/api/v3${apiPath}`, {
      ...init,
      signal: controller.signal,
      headers: {
        ...arrHeaders(apiKey, init.body !== undefined),
        ...((init.headers as Record<string, string> | undefined) ?? {}),
      },
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}${txt ? `: ${txt.slice(0, 200)}` : ''}`);
    }
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as T;
  } finally {
    clearTimeout(timer);
  }
}

export async function listArrIndexers(
  url: string,
  apiKey: string,
  fetchFn: typeof fetch = fetch,
): Promise<ArrIndexer[]> {
  const raw = await arrFetchJson<
    Array<{
      id: number;
      name: string;
      protocol?: string;
      priority?: number;
      enableRss?: boolean;
      enableAutomaticSearch?: boolean;
      enableInteractiveSearch?: boolean;
    }>
  >(url, apiKey, '/indexer', {}, fetchFn);

  return (raw ?? []).map((x) => ({
    id: x.id,
    name: x.name,
    protocol: x.protocol ?? 'torrent',
    priority: x.priority ?? 25,
    enableRss: Boolean(x.enableRss),
    enableAutomaticSearch: Boolean(x.enableAutomaticSearch),
    enableInteractiveSearch: Boolean(x.enableInteractiveSearch),
    likelyPrivate: isLikelyPrivateIndexer(x.name),
  }));
}

export async function testArrConnection(
  url: string,
  apiKey: string,
  fetchFn: typeof fetch = fetch,
): Promise<{
  ok: boolean;
  version?: string;
  indexers?: ArrIndexer[];
  rootFolders?: ArrRootFolder[];
  qualityProfiles?: ArrQualityProfile[];
  error?: string;
}> {
  try {
    const [sys, indexers, rootFolders, qualityProfiles] = await Promise.all([
      arrFetchJson<{ version?: string }>(url, apiKey, '/system/status', {}, fetchFn, 6000),
      listArrIndexers(url, apiKey, fetchFn),
      arrFetchJson<ArrRootFolder[]>(url, apiKey, '/rootfolder', {}, fetchFn, 6000),
      arrFetchJson<ArrQualityProfile[]>(url, apiKey, '/qualityprofile', {}, fetchFn, 6000),
    ]);
    return {
      ok: true,
      version: sys?.version ?? 'unknown',
      indexers,
      rootFolders: rootFolders ?? [],
      qualityProfiles: qualityProfiles ?? [],
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function ensureArrTag(
  url: string,
  apiKey: string,
  label = FLOWTUBE_ARR_TAG,
  fetchFn: typeof fetch = fetch,
): Promise<number> {
  const tags = await arrFetchJson<Array<{ id: number; label: string }>>(url, apiKey, '/tag', {}, fetchFn);
  const existing = (tags ?? []).find((t) => t.label.toLowerCase() === label.toLowerCase());
  if (existing) return existing.id;
  const created = await arrFetchJson<{ id: number; label: string }>(
    url,
    apiKey,
    '/tag',
    { method: 'POST', body: JSON.stringify({ label }) },
    fetchFn,
  );
  return created.id;
}

export async function listArrQualityProfiles(
  url: string,
  apiKey: string,
  fetchFn: typeof fetch = fetch,
): Promise<ArrQualityProfile[]> {
  return (await arrFetchJson<ArrQualityProfile[]>(url, apiKey, '/qualityprofile', {}, fetchFn)) ?? [];
}

export async function pickDefaultRootAndProfile(
  url: string,
  apiKey: string,
  fetchFn: typeof fetch = fetch,
  preferredProfileId?: number,
): Promise<{ rootFolderPath: string; qualityProfileId: number }> {
  const [roots, profiles] = await Promise.all([
    arrFetchJson<ArrRootFolder[]>(url, apiKey, '/rootfolder', {}, fetchFn),
    arrFetchJson<ArrQualityProfile[]>(url, apiKey, '/qualityprofile', {}, fetchFn),
  ]);
  if (!roots?.length) throw new Error('No root folder configured');
  if (!profiles?.length) throw new Error('No quality profile configured');

  const explicit =
    preferredProfileId && preferredProfileId > 0
      ? profiles.find((p) => p.id === preferredProfileId)
      : undefined;

  const preferred =
    explicit ||
    profiles.find((p) => /720p\/1080p/i.test(p.name)) ||
    profiles.find((p) => /1080p/i.test(p.name)) ||
    profiles.find((p) => /^any$/i.test(p.name)) ||
    profiles[0];

  return {
    rootFolderPath: roots[0].path,
    qualityProfileId: preferred.id,
  };
}

// --- Sonarr Operations ---

export async function listSonarrSeries(
  url: string,
  apiKey: string,
  fetchFn: typeof fetch = fetch,
): Promise<SonarrSeries[]> {
  return (await arrFetchJson<SonarrSeries[]>(url, apiKey, '/series', {}, fetchFn)) ?? [];
}

export async function getSonarrSeriesById(
  url: string,
  apiKey: string,
  seriesId: number,
  fetchFn: typeof fetch = fetch,
): Promise<SonarrSeries | null> {
  try {
    return await arrFetchJson<SonarrSeries>(url, apiKey, `/series/${seriesId}`, {}, fetchFn);
  } catch {
    return null;
  }
}

export async function lookupSonarrSeries(
  url: string,
  apiKey: string,
  term: string,
  fetchFn: typeof fetch = fetch,
): Promise<SonarrSeries[]> {
  return (
    (await arrFetchJson<SonarrSeries[]>(
      url,
      apiKey,
      `/series/lookup?term=${encodeURIComponent(term)}`,
      {},
      fetchFn,
    )) ?? []
  );
}

/**
 * Adds a series to Sonarr strictly UNMONITORED (`monitored: false`, `monitor: 'none'`,
 * `searchForMissingEpisodes: false`) so Sonarr's RSS sync and automatic search NEVER
 * touch private trackers for FlowTube acquisitions.
 */
export async function ensureUnmonitoredSonarrSeries(
  url: string,
  apiKey: string,
  lookupItem: SonarrSeries,
  fetchFn: typeof fetch = fetch,
  preferredProfileId?: number,
): Promise<SonarrSeries> {
  const existingList = await listSonarrSeries(url, apiKey, fetchFn);
  const existing = existingList.find((s) => s.tvdbId === lookupItem.tvdbId);
  if (existing) return existing;

  const [tagId, defaults] = await Promise.all([
    ensureArrTag(url, apiKey, FLOWTUBE_ARR_TAG, fetchFn),
    pickDefaultRootAndProfile(url, apiKey, fetchFn, preferredProfileId),
  ]);

  const unmonitoredSeasons = (lookupItem.seasons ?? []).map((s) => ({
    seasonNumber: s.seasonNumber,
    monitored: false,
  }));

  const payload = {
    ...lookupItem,
    monitored: false,
    seasonFolder: true,
    qualityProfileId: defaults.qualityProfileId,
    rootFolderPath: defaults.rootFolderPath,
    tags: [...new Set([...(lookupItem.tags ?? []), tagId])],
    seasons: unmonitoredSeasons,
    addOptions: {
      monitor: 'none',
      searchForMissingEpisodes: false,
      searchForCutoffUnmetEpisodes: false,
    },
  };

  const created = await arrFetchJson<SonarrSeries>(
    url,
    apiKey,
    '/series',
    { method: 'POST', body: JSON.stringify(payload) },
    fetchFn,
  );

  // Sonarr populates episode rows asynchronously (`RefreshSeries`) over ~1-3s after POST /series.
  // Poll `/episode?seriesId=` briefly so an immediate `/release?seriesId=&seasonNumber=` search sees the episodes.
  if (created?.id) {
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        const eps = await arrFetchJson<unknown[]>(
          url,
          apiKey,
          `/episode?seriesId=${created.id}`,
          {},
          fetchFn,
          4000,
        );
        if (Array.isArray(eps) && eps.length > 0) {
          return (await getSonarrSeriesById(url, apiKey, created.id, fetchFn)) ?? created;
        }
      } catch {
        // ignore transient refresh check error
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  return created;
}

// --- Radarr Operations ---

export async function listRadarrMovies(
  url: string,
  apiKey: string,
  fetchFn: typeof fetch = fetch,
): Promise<RadarrMovie[]> {
  return (await arrFetchJson<RadarrMovie[]>(url, apiKey, '/movie', {}, fetchFn)) ?? [];
}

export async function getRadarrMovieById(
  url: string,
  apiKey: string,
  movieId: number,
  fetchFn: typeof fetch = fetch,
): Promise<RadarrMovie | null> {
  try {
    return await arrFetchJson<RadarrMovie>(url, apiKey, `/movie/${movieId}`, {}, fetchFn);
  } catch {
    return null;
  }
}

export async function lookupRadarrMovie(
  url: string,
  apiKey: string,
  term: string,
  fetchFn: typeof fetch = fetch,
): Promise<RadarrMovie[]> {
  return (
    (await arrFetchJson<RadarrMovie[]>(
      url,
      apiKey,
      `/movie/lookup?term=${encodeURIComponent(term)}`,
      {},
      fetchFn,
    )) ?? []
  );
}

/**
 * Adds a movie to Radarr strictly UNMONITORED (`monitored: false`, `searchForMovie: false`)
 * so Radarr's RSS sync and automatic search NEVER touch private trackers.
 */
export async function ensureUnmonitoredRadarrMovie(
  url: string,
  apiKey: string,
  lookupItem: RadarrMovie,
  fetchFn: typeof fetch = fetch,
  preferredProfileId?: number,
): Promise<RadarrMovie> {
  const existingList = await listRadarrMovies(url, apiKey, fetchFn);
  const existing = existingList.find((m) => m.tmdbId === lookupItem.tmdbId);
  if (existing) return existing;

  const [tagId, defaults] = await Promise.all([
    ensureArrTag(url, apiKey, FLOWTUBE_ARR_TAG, fetchFn),
    pickDefaultRootAndProfile(url, apiKey, fetchFn, preferredProfileId),
  ]);

  const payload = {
    ...lookupItem,
    monitored: false,
    qualityProfileId: defaults.qualityProfileId,
    rootFolderPath: defaults.rootFolderPath,
    tags: [...new Set([...(lookupItem.tags ?? []), tagId])],
    addOptions: {
      monitor: 'none',
      searchForMovie: false,
    },
  };

  return await arrFetchJson<RadarrMovie>(
    url,
    apiKey,
    '/movie',
    { method: 'POST', body: JSON.stringify(payload) },
    fetchFn,
  );
}

// --- Public-Tracker-Only Release Filtering & Targeted Grab ---

/**
 * Fail-closed release filter:
 * 1. `allowedIndexerIds` MUST be non-empty and contain `release.indexerId`.
 * 2. Only ignores "not monitored" rejections (caused by our intentional `monitored: false` safety shield);
 *    any quality, language, blocklist, or size rejection still blocks the release.
 * 3. Enforces minimum seeders and remaining disk budget.
 */
export function isAcceptablePublicRelease(
  release: ArrRelease,
  options: {
    allowedIndexerIds: number[];
    minSeeders: number;
    maxBytes: number;
  },
): boolean {
  if (!options.allowedIndexerIds.length) return false;
  if (!options.allowedIndexerIds.includes(release.indexerId)) return false;
  if (!release.guid || !release.size || release.size <= 0) return false;
  if (release.size > options.maxBytes) return false;
  if ((release.seeders ?? 0) < options.minSeeders) return false;

  const rejections = release.rejections ?? [];
  const fatalRejections = rejections.filter((r) => !/not monitored/i.test(r));
  if (fatalRejections.length > 0) return false;
  if (release.rejected && rejections.length === 0) return false;

  return true;
}

function isFullSeasonPackRelease(release: ArrRelease, seasonNumber: number): boolean {
  if (release.fullSeason === true) return true;
  if (Array.isArray(release.episodeNumbers) && release.episodeNumbers.length > 0) {
    return false;
  }
  const sPad = String(seasonNumber).padStart(2, '0');
  const packRegex = new RegExp(
    `\\bS0*${seasonNumber}\\b(?![._ -]*E\\d)|\\bSeason[._ -]*0*${seasonNumber}\\b|\\bS${sPad}\\.COMPLETE\\b`,
    'i',
  );
  const singleEpRegex = new RegExp(`\\bS0*${seasonNumber}[._ -]*E\\d+\\b`, 'i');
  return packRegex.test(release.title) && !singleEpRegex.test(release.title);
}

export interface PublicReleaseSelection {
  ok: boolean;
  mode?: 'season_pack' | 'episode_set' | 'movie';
  releases?: ArrRelease[];
  totalBytes?: number;
  blockedPrivateCount?: number;
  error?: string;
}

export async function searchSonarrSeasonPublicReleases(
  url: string,
  apiKey: string,
  seriesId: number,
  seasonNumber: number,
  expectedEpisodeCount: number,
  options: {
    allowedIndexerIds: number[];
    minSeeders: number;
    maxBytes: number;
  },
  fetchFn: typeof fetch = fetch,
): Promise<PublicReleaseSelection> {
  if (!options.allowedIndexerIds.length) {
    return {
      ok: false,
      error: 'No Allowed Public Indexers selected for Sonarr (fail-closed to protect private trackers).',
    };
  }

  const all =
    (await arrFetchJson<ArrRelease[]>(
      url,
      apiKey,
      `/release?seriesId=${seriesId}&seasonNumber=${seasonNumber}`,
      {},
      fetchFn,
      45_000,
    )) ?? [];

  const blockedPrivateCount = all.filter(
    (r) => !options.allowedIndexerIds.includes(r.indexerId),
  ).length;

  const eligible = all
    .filter((r) => isAcceptablePublicRelease(r, options))
    .sort((a, b) => (b.seeders ?? 0) - (a.seeders ?? 0));

  if (eligible.length === 0) {
    return {
      ok: false,
      blockedPrivateCount,
      error: `No qualifying public-tracker releases found for Season ${seasonNumber} (${blockedPrivateCount} non-whitelisted releases ignored).`,
    };
  }

  // 1. Prefer a full Season Pack so we grab the entire season cleanly in one torrent
  const packs = eligible.filter((r) => isFullSeasonPackRelease(r, seasonNumber));
  if (packs.length > 0) {
    const best = packs[0];
    return {
      ok: true,
      mode: 'season_pack',
      releases: [best],
      totalBytes: best.size,
      blockedPrivateCount,
    };
  }

  // 2. Fallback: only grab individual episodes if 100% of episodes in the season are covered
  const needed = Math.max(1, expectedEpisodeCount);
  if (expectedEpisodeCount > 0) {
    const chosenByEp = new Map<number, ArrRelease>();
    for (const rel of eligible) {
      const eps = rel.episodeNumbers ?? [];
      for (const epNum of eps) {
        if (epNum >= 1 && epNum <= needed && !chosenByEp.has(epNum)) {
          chosenByEp.set(epNum, rel);
        }
      }
    }
    if (chosenByEp.size >= needed) {
      const uniqueReleases = [...new Map([...chosenByEp.values()].map((r) => [r.guid, r])).values()];
      const totalBytes = uniqueReleases.reduce((sum, r) => sum + r.size, 0);
      if (totalBytes <= options.maxBytes) {
        return {
          ok: true,
          mode: 'episode_set',
          releases: uniqueReleases,
          totalBytes,
          blockedPrivateCount,
        };
      }
    }
  }

  return {
    ok: false,
    blockedPrivateCount,
    error: `No complete Season ${seasonNumber} pack (or 100% complete episode set) found on allowed public trackers.`,
  };
}

export async function searchRadarrMoviePublicReleases(
  url: string,
  apiKey: string,
  movieId: number,
  options: {
    allowedIndexerIds: number[];
    minSeeders: number;
    maxBytes: number;
  },
  fetchFn: typeof fetch = fetch,
): Promise<PublicReleaseSelection> {
  if (!options.allowedIndexerIds.length) {
    return {
      ok: false,
      error: 'No Allowed Public Indexers selected for Radarr (fail-closed to protect private trackers).',
    };
  }

  const all =
    (await arrFetchJson<ArrRelease[]>(
      url,
      apiKey,
      `/release?movieId=${movieId}`,
      {},
      fetchFn,
      45_000,
    )) ?? [];

  const blockedPrivateCount = all.filter(
    (r) => !options.allowedIndexerIds.includes(r.indexerId),
  ).length;

  const eligible = all
    .filter((r) => isAcceptablePublicRelease(r, options))
    .sort((a, b) => (b.seeders ?? 0) - (a.seeders ?? 0));

  if (eligible.length === 0) {
    return {
      ok: false,
      blockedPrivateCount,
      error: `No qualifying public-tracker movie releases found (${blockedPrivateCount} non-whitelisted releases ignored).`,
    };
  }

  const best = eligible[0];
  return {
    ok: true,
    mode: 'movie',
    releases: [best],
    totalBytes: best.size,
    blockedPrivateCount,
  };
}

export async function grabArrRelease(
  url: string,
  apiKey: string,
  guid: string,
  indexerId: number,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  await arrFetchJson<unknown>(
    url,
    apiKey,
    '/release',
    {
      method: 'POST',
      body: JSON.stringify({ guid, indexerId }),
    },
    fetchFn,
    20_000,
  );
}

export async function getArrQueue(
  url: string,
  apiKey: string,
  fetchFn: typeof fetch = fetch,
): Promise<ArrQueueItem[]> {
  const data = await arrFetchJson<{ records?: ArrQueueItem[] }>(
    url,
    apiKey,
    '/queue?page=1&pageSize=200',
    {},
    fetchFn,
  );
  return data?.records ?? [];
}

export async function deleteArrQueueItem(
  url: string,
  apiKey: string,
  queueId: number,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  await arrFetchJson<unknown>(
    url,
    apiKey,
    `/queue/${queueId}?removeFromClient=true&blocklist=true`,
    { method: 'DELETE' },
    fetchFn,
  );
}

// --- Copyarr Operations (:8686) ---

export async function getCopyarrStatus(
  url: string,
  fetchFn: typeof fetch = fetch,
): Promise<CopyarrStatusSummary> {
  const base = url.trim().replace(/\/+$/, '');
  if (!base) {
    return { reachable: false, scanning: false, queueJobs: 0, doneJobs: 0, error: 'Copyarr URL not set' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetchFn(`${base}/api/status`, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      return {
        reachable: false,
        scanning: false,
        queueJobs: 0,
        doneJobs: 0,
        error: `HTTP ${res.status}`,
      };
    }
    const data = (await res.json()) as {
      scanning?: boolean;
      queue?: { jobs?: number };
      jobs?: { done?: number };
    };
    return {
      reachable: true,
      scanning: Boolean(data.scanning),
      queueJobs: Number(data.queue?.jobs ?? 0),
      doneJobs: Number(data.jobs?.done ?? 0),
    };
  } catch (err) {
    return {
      reachable: false,
      scanning: false,
      queueJobs: 0,
      doneJobs: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function listCopyarrJobs(
  url: string,
  limit = 80,
  fetchFn: typeof fetch = fetch,
): Promise<CopyarrJob[]> {
  const base = url.trim().replace(/\/+$/, '');
  if (!base) return [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetchFn(`${base}/api/jobs?limit=${limit}`, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return [];
    const data = (await res.json()) as CopyarrJob[];
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

function normalizeTokens(input: string): string[] {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2 && t !== 'the');
}

export function matchCopyarrTransferState(
  jobs: CopyarrJob[],
  title: string,
  releaseTitle?: string | null,
  seasonNumber?: number,
): { state: 'queued' | 'running' | 'done' | 'failed' | null; completedAt: string | null } {
  const titleTokens = normalizeTokens(title);
  const relTokens = releaseTitle ? normalizeTokens(releaseTitle).slice(0, 4) : [];
  if (titleTokens.length === 0 && relTokens.length === 0) {
    return { state: null, completedAt: null };
  }

  const matched = jobs.filter((j) => {
    const hay = `${j.rel_root ?? ''} ${j.display_name ?? ''}`.toLowerCase();
    const hayNorm = hay.replace(/[^a-z0-9]+/g, ' ');
    const matchesTitle =
      titleTokens.length > 0 && titleTokens.every((tok) => hayNorm.includes(tok));
    const matchesRel =
      relTokens.length >= 2 && relTokens.every((tok) => hayNorm.includes(tok));
    if (!matchesTitle && !matchesRel) return false;
    if (seasonNumber && seasonNumber > 0) {
      const sPad = String(seasonNumber).padStart(2, '0');
      const hasSeasonHint =
        hay.includes(`s${sPad}`) ||
        hay.includes(`season ${seasonNumber}`) ||
        hay.includes(`season ${sPad}`);
      if (!hasSeasonHint && !matchesRel) return false;
    }
    return true;
  });

  if (matched.length === 0) return { state: null, completedAt: null };

  if (matched.some((j) => j.state === 'running')) return { state: 'running', completedAt: null };
  if (matched.some((j) => j.state === 'queued' || j.state === 'pending')) {
    return { state: 'queued', completedAt: null };
  }
  const doneJob = matched.find((j) => j.state === 'done');
  if (doneJob) {
    return { state: 'done', completedAt: doneJob.completed_at ?? new Date().toISOString() };
  }
  if (matched.some((j) => j.state === 'failed')) return { state: 'failed', completedAt: null };
  return { state: null, completedAt: null };
}
