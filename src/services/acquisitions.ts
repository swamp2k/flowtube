import type { AcquisitionRow, DB, TvChannelRow } from '../db/index.js';
import { getSettings } from './settings.js';
import { callLlmJson } from './llm.js';
import { parseChannelModeConfig, rebuildChannelSchedule } from './scheduler.js';
import {
  deleteArrQueueItem,
  ensureUnmonitoredRadarrMovie,
  ensureUnmonitoredSonarrSeries,
  getArrQueue,
  getCopyarrStatus,
  getRadarrMovieById,
  getSonarrSeriesById,
  grabArrRelease,
  listCopyarrJobs,
  listRadarrMovies,
  listSonarrSeries,
  lookupRadarrMovie,
  lookupSonarrSeries,
  matchCopyarrTransferState,
  parseAllowedIndexerIds,
  searchRadarrMoviePublicReleases,
  searchSonarrSeasonPublicReleases,
  type CopyarrStatusSummary,
} from './arrClients.js';

export interface AcquisitionWithChannel extends AcquisitionRow {
  channel_name: string | null;
  channel_number: number | null;
}

export interface AcquisitionsBudgetSummary {
  activeSeasons: number;
  maxActiveSeasons: number;
  moviesThisWeek: number;
  maxWeeklyMovies: number;
  usedBytes: number;
  usedGb: number;
  maxBudgetGb: number;
  remainingBytes: number;
}

export interface AcquisitionsOverview {
  settings: {
    acq_enabled: boolean;
    acq_auto_download: boolean;
    acq_max_active_seasons: number;
    acq_max_weekly_movies: number;
    acq_max_budget_gb: number;
    acq_stall_timeout_hours: number;
    acq_min_seeders: number;
    acq_last_scout_at: string;
    sonarrConfigured: boolean;
    radarrConfigured: boolean;
    copyarrConfigured: boolean;
    sonarrAllowedIndexerIds: number[];
    radarrAllowedIndexerIds: number[];
    sonarrQualityProfileId: number;
    radarrQualityProfileId: number;
  };
  budget: AcquisitionsBudgetSummary;
  copyarr: CopyarrStatusSummary;
  items: AcquisitionWithChannel[];
}

const GB_BYTES = 1024 * 1024 * 1024;

export function computeAcquisitionsBudget(db: DB, now = new Date()): AcquisitionsBudgetSummary {
  const settings = getSettings(db);

  const activeSeasons = (
    db
      .prepare(
        `SELECT COUNT(*) as c FROM acquisitions
         WHERE media_kind = 'tv_season'
           AND status IN ('searching', 'downloading', 'transferring', 'indexing')`,
      )
      .get() as { c: number }
  ).c;

  const weekAgoIso = new Date(now.getTime() - 7 * 24 * 3600 * 1000).toISOString();
  const moviesThisWeek = (
    db
      .prepare(
        `SELECT COUNT(*) as c FROM acquisitions
         WHERE media_kind = 'movie'
           AND status IN ('searching', 'downloading', 'transferring', 'indexing', 'ready')
           AND COALESCE(grabbed_at, requested_at) >= ?`,
      )
      .get(weekAgoIso) as { c: number }
  ).c;

  const usedBytes = (
    db
      .prepare(
        `SELECT COALESCE(SUM(size_bytes), 0) as total FROM acquisitions
         WHERE status IN ('downloading', 'transferring', 'indexing', 'ready')`,
      )
      .get() as { total: number }
  ).total;

  const maxBudgetBytes = settings.acq_max_budget_gb * GB_BYTES;
  const remainingBytes = Math.max(0, maxBudgetBytes - usedBytes);

  return {
    activeSeasons,
    maxActiveSeasons: settings.acq_max_active_seasons,
    moviesThisWeek,
    maxWeeklyMovies: settings.acq_max_weekly_movies,
    usedBytes,
    usedGb: Math.round((usedBytes / GB_BYTES) * 10) / 10,
    maxBudgetGb: settings.acq_max_budget_gb,
    remainingBytes,
  };
}

export function listAcquisitions(db: DB): AcquisitionWithChannel[] {
  return db
    .prepare(
      `SELECT a.*, c.name AS channel_name, c.channel_number AS channel_number
       FROM acquisitions a
       LEFT JOIN tv_channels c ON c.id = a.tv_channel_id
       ORDER BY
         CASE a.status
           WHEN 'downloading' THEN 1
           WHEN 'transferring' THEN 2
           WHEN 'indexing' THEN 3
           WHEN 'searching' THEN 4
           WHEN 'planned' THEN 5
           WHEN 'ready' THEN 6
           WHEN 'stalled' THEN 7
           ELSE 8
         END ASC,
         a.id DESC
       LIMIT 100`,
    )
    .all() as AcquisitionWithChannel[];
}

export async function getAcquisitionsOverview(
  db: DB,
  fetchFn: typeof fetch = fetch,
): Promise<AcquisitionsOverview> {
  const settings = getSettings(db);
  const budget = computeAcquisitionsBudget(db);
  const copyarr = settings.copyarr_url
    ? await getCopyarrStatus(settings.copyarr_url, fetchFn)
    : { reachable: false, scanning: false, queueJobs: 0, doneJobs: 0 };

  return {
    settings: {
      acq_enabled: settings.acq_enabled,
      acq_auto_download: settings.acq_auto_download,
      acq_max_active_seasons: settings.acq_max_active_seasons,
      acq_max_weekly_movies: settings.acq_max_weekly_movies,
      acq_max_budget_gb: settings.acq_max_budget_gb,
      acq_stall_timeout_hours: settings.acq_stall_timeout_hours,
      acq_min_seeders: settings.acq_min_seeders,
      acq_last_scout_at: settings.acq_last_scout_at,
      sonarrConfigured: Boolean(settings.sonarr_url && settings.sonarr_api_key),
      radarrConfigured: Boolean(settings.radarr_url && settings.radarr_api_key),
      copyarrConfigured: Boolean(settings.copyarr_url),
      sonarrAllowedIndexerIds: parseAllowedIndexerIds(settings.sonarr_allowed_indexer_ids),
      radarrAllowedIndexerIds: parseAllowedIndexerIds(settings.radarr_allowed_indexer_ids),
      sonarrQualityProfileId: settings.sonarr_quality_profile_id,
      radarrQualityProfileId: settings.radarr_quality_profile_id,
    },
    budget,
    copyarr,
    items: listAcquisitions(db),
  };
}

interface LlmAcquisitionProposal {
  tv_shows?: Array<{
    title: string;
    year?: number;
    channel_number?: number;
    rationale?: string;
  }>;
  movies?: Array<{
    title: string;
    year?: number;
    channel_number?: number;
    rationale?: string;
  }>;
}

/**
 * 100% READ-ONLY Scout: asks the AI TV Director for syndicated TV shows (Season 1)
 * and Friday-night feature films that fit the user's Plex 24/7 channels and are NOT
 * already in Sonarr/Radarr. Inserts verified TVDB/TMDB matches as `status = 'planned'`.
 * Never triggers downloads unless `acq_auto_download` is explicitly enabled.
 */
export async function scoutAcquisitionsWithDirector(
  db: DB,
  options: {
    mode?: 'both' | 'tv' | 'movies';
    customPrompt?: string;
    fetchFn?: typeof fetch;
  } = {},
): Promise<{
  ok: boolean;
  plannedTv: number;
  plannedMovies: number;
  addedIds: number[];
  autoDispatched: number;
  error?: string;
}> {
  const fetchFn = options.fetchFn ?? fetch;
  const mode = options.mode ?? 'both';
  const settings = getSettings(db);

  if (settings.llm_provider === 'disabled') {
    return {
      ok: false,
      plannedTv: 0,
      plannedMovies: 0,
      addedIds: [],
      autoDispatched: 0,
      error: 'AI Provider is disabled in Settings.',
    };
  }

  const wantTv = (mode === 'both' || mode === 'tv') && Boolean(settings.sonarr_url && settings.sonarr_api_key);
  const wantMovies =
    (mode === 'both' || mode === 'movies') && Boolean(settings.radarr_url && settings.radarr_api_key);

  if (!wantTv && !wantMovies) {
    return {
      ok: false,
      plannedTv: 0,
      plannedMovies: 0,
      addedIds: [],
      autoDispatched: 0,
      error: 'Configure Sonarr and/or Radarr URL + API key in Settings first.',
    };
  }

  const plexChannels = db
    .prepare("SELECT * FROM tv_channels WHERE enabled = 1 AND channel_mode = 'plex_247' ORDER BY channel_number ASC")
    .all() as TvChannelRow[];

  const tvChannels = plexChannels.filter((c) => {
    const cfg = parseChannelModeConfig(c.channel_mode_config);
    return cfg.media_type === 'episode';
  });
  const movieChannels = plexChannels.filter((c) => {
    const cfg = parseChannelModeConfig(c.channel_mode_config);
    return cfg.media_type !== 'episode';
  });

  const [existingSeries, existingMovies] = await Promise.all([
    wantTv ? listSonarrSeries(settings.sonarr_url, settings.sonarr_api_key, fetchFn) : Promise.resolve([]),
    wantMovies ? listRadarrMovies(settings.radarr_url, settings.radarr_api_key, fetchFn) : Promise.resolve([]),
  ]);

  const ownedSeriesTvdb = new Set(
    existingSeries
      .filter((s) => (s.statistics?.episodeFileCount ?? 0) > 0)
      .map((s) => s.tvdbId),
  );
  const ownedSeriesTitles = existingSeries
    .filter((s) => (s.statistics?.episodeFileCount ?? 0) > 0)
    .map((s) => s.title)
    .slice(0, 120);

  const ownedMovieTmdb = new Set(existingMovies.filter((m) => m.hasFile).map((m) => m.tmdbId));
  const ownedMovieTitles = existingMovies
    .filter((m) => m.hasFile)
    .map((m) => m.title)
    .slice(0, 120);

  const existingAcqs = db
    .prepare('SELECT media_kind, external_id, season_number, title FROM acquisitions')
    .all() as Array<{ media_kind: string; external_id: number; season_number: number; title: string }>;
  const existingAcqTitles = existingAcqs.map((a) => a.title);

  const tvChannelLines = tvChannels
    .map((c) => {
      const cfg = parseChannelModeConfig(c.channel_mode_config);
      return `- #${c.channel_number} ${c.name} (genre: ${cfg.genre || 'Any TV'})`;
    })
    .join('\n');

  const movieChannelLines = movieChannels
    .map((c) => {
      const cfg = parseChannelModeConfig(c.channel_mode_config);
      return `- #${c.channel_number} ${c.name} (genre: ${cfg.genre || 'Feature Films'})`;
    })
    .join('\n');

  const systemPrompt = `You are the Syndication & Acquisitions Director for a 1999/early-2000s linear cable TV box.
Pick iconic, widely-seeded, crowd-pleasing syndicated TV shows (easy to drop into on linear TV: sitcoms, 90s/00s sci-fi, mystery, procedural, classic animation) and Friday-night feature films that match the user's Plex channels and are NOT already in their library.
Prefer well-known English-language classics with strong public-tracker availability (1990–2024).
Return strict JSON only:
{
  "tv_shows": [{ "title": "Exact Series Title", "year": 2005, "channel_number": 44, "rationale": "1 short sentence" }],
  "movies": [{ "title": "Exact Movie Title", "year": 1999, "channel_number": 48, "rationale": "1 short sentence" }]
}`;

  const userPrompt = [
    wantTv
      ? `Target TV Channels (propose 3 shows):\n${tvChannelLines || '- #40 Comedy Central / #44 Sci-Fi & Crime TV'}`
      : 'Skip tv_shows (return []).',
    wantMovies
      ? `Target Movie Channels (propose 3 Friday-night movies):\n${movieChannelLines || '- #48 HBO Cinema'}`
      : 'Skip movies (return []).',
    options.customPrompt?.trim() ? `Director Note from Viewer: ${options.customPrompt.trim()}` : '',
    `Already owned TV shows (DO NOT repeat): ${ownedSeriesTitles.join(', ') || 'none'}`,
    `Already owned Movies (DO NOT repeat): ${ownedMovieTitles.slice(0, 80).join(', ') || 'none'}`,
    `Already in Acquisitions queue (DO NOT repeat): ${existingAcqTitles.join(', ') || 'none'}`,
  ]
    .filter(Boolean)
    .join('\n\n');

  const llmRes = await callLlmJson<LlmAcquisitionProposal>(
    db,
    { systemPrompt, userPrompt, maxTokens: 2048, timeoutMs: 45_000 },
    fetchFn,
  );

  if (!llmRes.ok || !llmRes.data) {
    return {
      ok: false,
      plannedTv: 0,
      plannedMovies: 0,
      addedIds: [],
      autoDispatched: 0,
      error: (!llmRes.ok ? llmRes.error : undefined) || 'LLM returned invalid acquisitions JSON',
    };
  }

  const channelByNum = new Map(plexChannels.map((c) => [c.channel_number, c.id]));
  const defaultTvChannelId = tvChannels[0]?.id ?? plexChannels[0]?.id ?? null;
  const defaultMovieChannelId = movieChannels[0]?.id ?? plexChannels[0]?.id ?? null;

  const insertStmt = db.prepare(
    `INSERT OR IGNORE INTO acquisitions
      (media_kind, tv_channel_id, title, year, external_id, season_number, arr_item_id, status, episode_count, rationale)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'planned', ?, ?)`,
  );

  let plannedTv = 0;
  let plannedMovies = 0;
  const addedIds: number[] = [];

  if (wantTv && Array.isArray(llmRes.data.tv_shows)) {
    for (const item of llmRes.data.tv_shows.slice(0, 4)) {
      if (!item?.title?.trim()) continue;
      const results = await lookupSonarrSeries(
        settings.sonarr_url,
        settings.sonarr_api_key,
        item.title.trim(),
        fetchFn,
      ).catch(() => []);
      const match = results[0];
      if (!match?.tvdbId) continue;
      if (ownedSeriesTvdb.has(match.tvdbId)) continue;

      const s1 = (match.seasons ?? []).find((s) => s.seasonNumber === 1);
      if (!s1) continue;
      const epCount = s1.statistics?.totalEpisodeCount ?? s1.statistics?.episodeCount ?? 0;
      const existingInSonarr = existingSeries.find((s) => s.tvdbId === match.tvdbId);
      const chId = (item.channel_number && channelByNum.get(item.channel_number)) || defaultTvChannelId;

      const info = insertStmt.run(
        'tv_season',
        chId,
        match.title,
        match.year ?? item.year ?? null,
        match.tvdbId,
        1, // Always Season 1 first!
        existingInSonarr?.id ?? null,
        epCount,
        item.rationale?.trim() || 'Syndicated Season 1 pilot run',
      );
      if (info.changes > 0) {
        plannedTv++;
        addedIds.push(Number(info.lastInsertRowid));
      }
    }
  }

  if (wantMovies && Array.isArray(llmRes.data.movies)) {
    for (const item of llmRes.data.movies.slice(0, 4)) {
      if (!item?.title?.trim()) continue;
      const term = item.year ? `${item.title.trim()} ${item.year}` : item.title.trim();
      const results = await lookupRadarrMovie(
        settings.radarr_url,
        settings.radarr_api_key,
        term,
        fetchFn,
      ).catch(() => []);
      const match = results[0];
      if (!match?.tmdbId) continue;
      if (ownedMovieTmdb.has(match.tmdbId)) continue;

      const existingInRadarr = existingMovies.find((m) => m.tmdbId === match.tmdbId);
      const chId = (item.channel_number && channelByNum.get(item.channel_number)) || defaultMovieChannelId;

      const info = insertStmt.run(
        'movie',
        chId,
        match.title,
        match.year ?? item.year ?? null,
        match.tmdbId,
        0,
        existingInRadarr?.id ?? null,
        1,
        item.rationale?.trim() || 'Friday Night Cinema feature pick',
      );
      if (info.changes > 0) {
        plannedMovies++;
        addedIds.push(Number(info.lastInsertRowid));
      }
    }
  }

  db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES ('acq_last_scout_at', ?, CURRENT_TIMESTAMP)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
  ).run(new Date().toISOString());

  let autoDispatched = 0;
  if (settings.acq_auto_download) {
    const tick = await advanceAcquisitionsPipeline(db, { fetchFn });
    autoDispatched = tick.dispatched;
  }

  return { ok: true, plannedTv, plannedMovies, addedIds, autoDispatched };
}

/**
 * Dry-Run Public-Tracker Release Verification:
 * Adds the item strictly UNMONITORED (`monitored: false`, `searchForMissing: false`) so
 * Sonarr/Radarr NEVER auto-searches or RSS-grabs from private trackers, then searches
 * `/api/v3/release` and filters strictly against `Allowed Public Indexers`.
 * Does NOT download anything — records the verified public release on the `'planned'` row!
 */
export async function previewPublicReleaseForAcquisition(
  db: DB,
  acquisitionId: number,
  fetchFn: typeof fetch = fetch,
): Promise<{
  ok: boolean;
  acquisition?: AcquisitionWithChannel;
  mode?: string;
  blockedPrivateCount?: number;
  error?: string;
}> {
  const row = db.prepare('SELECT * FROM acquisitions WHERE id = ?').get(acquisitionId) as
    | AcquisitionRow
    | undefined;
  if (!row) return { ok: false, error: 'Acquisition item not found.' };

  const settings = getSettings(db);
  const budget = computeAcquisitionsBudget(db);
  const maxBytes = Math.max(2 * GB_BYTES, budget.remainingBytes);

  if (row.media_kind === 'tv_season') {
    if (!settings.sonarr_url || !settings.sonarr_api_key) {
      return { ok: false, error: 'Sonarr is not configured.' };
    }
    const allowedIndexerIds = parseAllowedIndexerIds(settings.sonarr_allowed_indexer_ids);
    if (!allowedIndexerIds.length) {
      return {
        ok: false,
        error: 'Select at least one Allowed Public Indexer for Sonarr first (private trackers are blocked by default).',
      };
    }

    let seriesId = row.arr_item_id;
    let expectedEps = row.episode_count;
    if (!seriesId) {
      const lookedUp = await lookupSonarrSeries(
        settings.sonarr_url,
        settings.sonarr_api_key,
        `tvdb:${row.external_id}`,
        fetchFn,
      );
      const item = lookedUp[0];
      if (!item) return { ok: false, error: `TVDB ${row.external_id} not found in Sonarr lookup.` };
      const added = await ensureUnmonitoredSonarrSeries(
        settings.sonarr_url,
        settings.sonarr_api_key,
        item,
        fetchFn,
        settings.sonarr_quality_profile_id,
      );
      seriesId = added.id ?? null;
      const sInfo = (added.seasons ?? []).find((s) => s.seasonNumber === row.season_number);
      expectedEps = sInfo?.statistics?.totalEpisodeCount ?? sInfo?.statistics?.episodeCount ?? expectedEps;
    }
    if (!seriesId) return { ok: false, error: 'Failed to register unmonitored series in Sonarr.' };

    const sel = await searchSonarrSeasonPublicReleases(
      settings.sonarr_url,
      settings.sonarr_api_key,
      seriesId,
      row.season_number,
      expectedEps,
      { allowedIndexerIds, minSeeders: settings.acq_min_seeders, maxBytes },
      fetchFn,
    );

    if (!sel.ok || !sel.releases?.length) {
      db.prepare(
        `UPDATE acquisitions
         SET arr_item_id = ?, last_error = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
      ).run(seriesId, sel.error ?? 'No qualifying public release found', row.id);
      return { ok: false, blockedPrivateCount: sel.blockedPrivateCount, error: sel.error };
    }

    const top = sel.releases[0];
    const titleSummary =
      sel.releases.length > 1
        ? `${top.title} (+${sel.releases.length - 1} episodes)`
        : top.title;

    db.prepare(
      `UPDATE acquisitions
       SET arr_item_id = ?,
           episode_count = CASE WHEN ? > 0 THEN ? ELSE episode_count END,
           indexer_id = ?,
           indexer_name = ?,
           release_guid = ?,
           release_title = ?,
           seeders = ?,
           size_bytes = ?,
           last_error = NULL,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
    ).run(
      seriesId,
      expectedEps,
      expectedEps,
      top.indexerId,
      top.indexer ?? `Indexer #${top.indexerId}`,
      JSON.stringify(sel.releases.map((r) => ({ guid: r.guid, indexerId: r.indexerId }))),
      titleSummary,
      top.seeders ?? null,
      sel.totalBytes ?? top.size,
      row.id,
    );

    const updated = listAcquisitions(db).find((a) => a.id === row.id);
    return {
      ok: true,
      acquisition: updated,
      mode: sel.mode,
      blockedPrivateCount: sel.blockedPrivateCount,
    };
  }

  // Movie
  if (!settings.radarr_url || !settings.radarr_api_key) {
    return { ok: false, error: 'Radarr is not configured.' };
  }
  const allowedIndexerIds = parseAllowedIndexerIds(settings.radarr_allowed_indexer_ids);
  if (!allowedIndexerIds.length) {
    return {
      ok: false,
      error: 'Select at least one Allowed Public Indexer for Radarr first (private trackers are blocked by default).',
    };
  }

  let movieId = row.arr_item_id;
  if (!movieId) {
    const lookedUp = await lookupRadarrMovie(
      settings.radarr_url,
      settings.radarr_api_key,
      `tmdb:${row.external_id}`,
      fetchFn,
    );
    const item = lookedUp[0];
    if (!item) return { ok: false, error: `TMDB ${row.external_id} not found in Radarr lookup.` };
    const added = await ensureUnmonitoredRadarrMovie(
      settings.radarr_url,
      settings.radarr_api_key,
      item,
      fetchFn,
      settings.radarr_quality_profile_id,
    );
    movieId = added.id ?? null;
  }
  if (!movieId) return { ok: false, error: 'Failed to register unmonitored movie in Radarr.' };

  const sel = await searchRadarrMoviePublicReleases(
    settings.radarr_url,
    settings.radarr_api_key,
    movieId,
    { allowedIndexerIds, minSeeders: settings.acq_min_seeders, maxBytes },
    fetchFn,
  );

  if (!sel.ok || !sel.releases?.length) {
    db.prepare(
      `UPDATE acquisitions
       SET arr_item_id = ?, last_error = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
    ).run(movieId, sel.error ?? 'No qualifying public movie release found', row.id);
    return { ok: false, blockedPrivateCount: sel.blockedPrivateCount, error: sel.error };
  }

  const top = sel.releases[0];
  db.prepare(
    `UPDATE acquisitions
     SET arr_item_id = ?,
         indexer_id = ?,
         indexer_name = ?,
         release_guid = ?,
         release_title = ?,
         seeders = ?,
         size_bytes = ?,
         last_error = NULL,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = ?`,
  ).run(
    movieId,
    top.indexerId,
    top.indexer ?? `Indexer #${top.indexerId}`,
    JSON.stringify([{ guid: top.guid, indexerId: top.indexerId }]),
    top.title,
    top.seeders ?? null,
    sel.totalBytes ?? top.size,
    row.id,
  );

  const updated = listAcquisitions(db).find((a) => a.id === row.id);
  return {
    ok: true,
    acquisition: updated,
    mode: sel.mode,
    blockedPrivateCount: sel.blockedPrivateCount,
  };
}

/**
 * Grabs a verified public-tracker release for a planned/stalled acquisition item.
 * Strictly enforces budget caps and Allowed Public Indexers (fail-closed).
 */
export async function grabPlannedAcquisition(
  db: DB,
  acquisitionId: number,
  fetchFn: typeof fetch = fetch,
): Promise<{ ok: boolean; acquisition?: AcquisitionWithChannel; error?: string }> {
  const row = db.prepare('SELECT * FROM acquisitions WHERE id = ?').get(acquisitionId) as
    | AcquisitionRow
    | undefined;
  if (!row) return { ok: false, error: 'Acquisition item not found.' };

  const settings = getSettings(db);
  const budget = computeAcquisitionsBudget(db);

  if (row.media_kind === 'tv_season' && budget.activeSeasons >= budget.maxActiveSeasons) {
    return {
      ok: false,
      error: `Active TV season cap reached (${budget.activeSeasons}/${budget.maxActiveSeasons}).`,
    };
  }
  if (row.media_kind === 'movie' && budget.moviesThisWeek >= budget.maxWeeklyMovies) {
    return {
      ok: false,
      error: `Weekly movie cap reached (${budget.moviesThisWeek}/${budget.maxWeeklyMovies}).`,
    };
  }
  if (budget.remainingBytes <= 0) {
    return {
      ok: false,
      error: `FlowTube disk budget exhausted (${budget.usedGb}/${budget.maxBudgetGb} GB).`,
    };
  }

  // Always re-verify public release selection if not already cached on the row
  let releasePairs: Array<{ guid: string; indexerId: number }> = [];
  if (row.release_guid) {
    try {
      const parsed = JSON.parse(row.release_guid);
      if (Array.isArray(parsed)) releasePairs = parsed;
    } catch {
      if (row.indexer_id) releasePairs = [{ guid: row.release_guid, indexerId: row.indexer_id }];
    }
  }

  if (releasePairs.length === 0) {
    const preview = await previewPublicReleaseForAcquisition(db, acquisitionId, fetchFn);
    if (!preview.ok) return { ok: false, error: preview.error };
    const refreshed = db.prepare('SELECT * FROM acquisitions WHERE id = ?').get(acquisitionId) as AcquisitionRow;
    if (refreshed.size_bytes > budget.remainingBytes) {
      return {
        ok: false,
        error: `Release (${Math.round(refreshed.size_bytes / GB_BYTES)} GB) exceeds remaining budget.`,
      };
    }
    releasePairs = JSON.parse(refreshed.release_guid || '[]');
  } else {
    if (row.size_bytes > budget.remainingBytes) {
      return {
        ok: false,
        error: `Release (${Math.round(row.size_bytes / GB_BYTES)} GB) exceeds remaining budget.`,
      };
    }
  }

  // Final fail-closed whitelist check right before POST /api/v3/release
  const allowedIds =
    row.media_kind === 'tv_season'
      ? parseAllowedIndexerIds(settings.sonarr_allowed_indexer_ids)
      : parseAllowedIndexerIds(settings.radarr_allowed_indexer_ids);

  if (!allowedIds.length || releasePairs.some((p) => !allowedIds.includes(p.indexerId))) {
    return {
      ok: false,
      error: 'Blocked: release indexer is not in Allowed Public Indexers.',
    };
  }

  const baseUrl = row.media_kind === 'tv_season' ? settings.sonarr_url : settings.radarr_url;
  const apiKey = row.media_kind === 'tv_season' ? settings.sonarr_api_key : settings.radarr_api_key;

  for (const pair of releasePairs) {
    await grabArrRelease(baseUrl, apiKey, pair.guid, pair.indexerId, fetchFn);
  }

  const nowIso = new Date().toISOString();
  db.prepare(
    `UPDATE acquisitions
     SET status = 'downloading',
         grabbed_at = ?,
         last_error = NULL,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = ?`,
  ).run(nowIso, acquisitionId);

  return {
    ok: true,
    acquisition: listAcquisitions(db).find((a) => a.id === acquisitionId),
  };
}

async function findInPlexByTitle(
  db: DB,
  title: string,
  mediaKind: 'tv_season' | 'movie',
  fetchFn: typeof fetch = fetch,
): Promise<string | null> {
  const settings = getSettings(db);
  if (!settings.plex_url || !settings.plex_token) return null;
  try {
    const plexType = mediaKind === 'tv_season' ? '2' : '1';
    const qs = new URLSearchParams({
      type: plexType,
      title,
    });
    const sectionsRes = await fetchFn(`${settings.plex_url}/library/sections`, {
      headers: { 'X-Plex-Token': settings.plex_token, Accept: 'application/json' },
    });
    if (!sectionsRes.ok) return null;
    const sData = (await sectionsRes.json()) as {
      MediaContainer?: { Directory?: Array<{ key?: string; type?: string }> };
    };
    const wantSectionType = mediaKind === 'tv_season' ? 'show' : 'movie';
    const sections = (sData.MediaContainer?.Directory ?? []).filter((d) => d.type === wantSectionType);

    const normTarget = title.toLowerCase().replace(/[^a-z0-9]+/g, '');
    for (const sec of sections) {
      if (!sec.key) continue;
      const r = await fetchFn(
        `${settings.plex_url}/library/sections/${encodeURIComponent(sec.key)}/all?${qs.toString()}`,
        { headers: { 'X-Plex-Token': settings.plex_token, Accept: 'application/json' } },
      );
      if (!r.ok) continue;
      const d = (await r.json()) as {
        MediaContainer?: { Metadata?: Array<{ ratingKey?: string; title?: string; leafCount?: number }> };
      };
      const match = (d.MediaContainer?.Metadata ?? []).find((m) => {
        const norm = (m.title ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
        if (norm !== normTarget) return false;
        if (mediaKind === 'tv_season' && (m.leafCount ?? 0) === 0) return false;
        return Boolean(m.ratingKey);
      });
      if (match?.ratingKey) return match.ratingKey;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 2-Steps-Ahead Acquisitions Pipeline Tick:
 * 1. Advances in-flight items across Sonarr/Radarr Queue -> Copyarr -> Sonarr/Radarr Import -> Plex Index -> Live EPG.
 * 2. Marks items exceeding `acq_stall_timeout_hours` as `'stalled'` and cleans up their queue entry.
 * 3. Queues Season N+1 as `'planned'` once >=75% of Season N's episodes have aired on FlowTube.
 * 4. Dispatches `'planned'` items ONLY when `acq_auto_download === true`.
 */
export async function advanceAcquisitionsPipeline(
  db: DB,
  options: { now?: Date; fetchFn?: typeof fetch } = {},
): Promise<{
  checked: number;
  promotedReady: number;
  stalled: number;
  nextSeasonsPlanned: number;
  dispatched: number;
}> {
  const now = options.now ?? new Date();
  const fetchFn = options.fetchFn ?? fetch;
  const settings = getSettings(db);

  const inFlight = db
    .prepare(
      `SELECT * FROM acquisitions
       WHERE status IN ('searching', 'downloading', 'transferring', 'indexing')`,
    )
    .all() as AcquisitionRow[];

  const [copyarrJobs, sonarrQueue, radarrQueue] = await Promise.all([
    settings.copyarr_url ? listCopyarrJobs(settings.copyarr_url, 100, fetchFn) : Promise.resolve([]),
    settings.sonarr_url && settings.sonarr_api_key
      ? getArrQueue(settings.sonarr_url, settings.sonarr_api_key, fetchFn).catch(() => [])
      : Promise.resolve([]),
    settings.radarr_url && settings.radarr_api_key
      ? getArrQueue(settings.radarr_url, settings.radarr_api_key, fetchFn).catch(() => [])
      : Promise.resolve([]),
  ]);

  const stallMs = settings.acq_stall_timeout_hours * 3600 * 1000;
  let promotedReady = 0;
  let stalled = 0;
  const channelsToRebuild = new Set<number>();

  for (const item of inFlight) {
    // 1. Check Copyarr transfer state
    const copyState = matchCopyarrTransferState(
      copyarrJobs,
      item.title,
      item.release_title,
      item.season_number,
    );

    // 2. Check Sonarr / Radarr import completion
    let filesImported = false;
    let epFileCount = item.episode_file_count;
    let epTotal = item.episode_count;
    let diskBytes = item.size_bytes;

    if (item.media_kind === 'tv_season' && item.arr_item_id && settings.sonarr_url && settings.sonarr_api_key) {
      const series = await getSonarrSeriesById(
        settings.sonarr_url,
        settings.sonarr_api_key,
        item.arr_item_id,
        fetchFn,
      );
      const season = (series?.seasons ?? []).find((s) => s.seasonNumber === item.season_number);
      if (season?.statistics) {
        epFileCount = season.statistics.episodeFileCount ?? epFileCount;
        epTotal = season.statistics.totalEpisodeCount || season.statistics.episodeCount || epTotal;
        if ((season.statistics.sizeOnDisk ?? 0) > 0) diskBytes = season.statistics.sizeOnDisk!;
        if (epTotal > 0 && epFileCount >= epTotal) {
          filesImported = true;
        } else if (epFileCount > 0 && copyState.state === 'done') {
          const inQueue = sonarrQueue.some((q) => q.seriesId === item.arr_item_id);
          if (!inQueue && epFileCount >= Math.max(1, Math.floor(epTotal * 0.9))) {
            filesImported = true;
          }
        }
      }
    } else if (item.media_kind === 'movie' && item.arr_item_id && settings.radarr_url && settings.radarr_api_key) {
      const movie = await getRadarrMovieById(
        settings.radarr_url,
        settings.radarr_api_key,
        item.arr_item_id,
        fetchFn,
      );
      if (movie?.hasFile) {
        filesImported = true;
        epFileCount = 1;
        epTotal = 1;
        if ((movie.sizeOnDisk ?? 0) > 0) diskBytes = movie.sizeOnDisk!;
      }
    }

    if (filesImported) {
      const plexKey = await findInPlexByTitle(db, item.title, item.media_kind, fetchFn);
      if (plexKey) {
        db.prepare(
          `UPDATE acquisitions
           SET status = 'ready',
               episode_file_count = ?,
               episode_count = ?,
               size_bytes = ?,
               copyarr_job_state = COALESCE(?, copyarr_job_state),
               copyarr_done_at = COALESCE(copyarr_done_at, ?),
               plex_rating_key = ?,
               ready_at = ?,
               last_error = NULL,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
        ).run(
          epFileCount,
          epTotal,
          diskBytes,
          copyState.state,
          copyState.completedAt,
          plexKey,
          now.toISOString(),
          item.id,
        );
        promotedReady++;
        if (item.tv_channel_id) channelsToRebuild.add(item.tv_channel_id);
        continue;
      }

      // Files imported in Sonarr/Radarr, waiting on Plex scanner
      db.prepare(
        `UPDATE acquisitions
         SET status = 'indexing',
             episode_file_count = ?,
             episode_count = ?,
             size_bytes = ?,
             copyarr_job_state = COALESCE(?, copyarr_job_state),
             copyarr_done_at = COALESCE(copyarr_done_at, ?),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
      ).run(epFileCount, epTotal, diskBytes, copyState.state, copyState.completedAt, item.id);
      continue;
    }

    // 3. Check Stall Timeout before updating downloading/transferring status
    const anchorMs = item.grabbed_at ? new Date(item.grabbed_at).getTime() : new Date(item.requested_at).getTime();
    if (Number.isFinite(anchorMs) && now.getTime() - anchorMs > stallMs) {
      if (item.media_kind === 'tv_season' && item.arr_item_id && settings.sonarr_url && settings.sonarr_api_key) {
        const qItems = sonarrQueue.filter((q) => q.seriesId === item.arr_item_id);
        for (const q of qItems) {
          await deleteArrQueueItem(settings.sonarr_url, settings.sonarr_api_key, q.id, fetchFn).catch(() => {});
        }
      } else if (item.media_kind === 'movie' && item.arr_item_id && settings.radarr_url && settings.radarr_api_key) {
        const qItems = radarrQueue.filter((q) => q.movieId === item.arr_item_id);
        for (const q of qItems) {
          await deleteArrQueueItem(settings.radarr_url, settings.radarr_api_key, q.id, fetchFn).catch(() => {});
        }
      }

      db.prepare(
        `UPDATE acquisitions
         SET status = 'stalled',
             copyarr_job_state = COALESCE(?, copyarr_job_state),
             last_error = ?,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
      ).run(
        copyState.state,
        `Stalled after ${settings.acq_stall_timeout_hours}h — queue slot freed for backup.`,
        item.id,
      );
      stalled++;
      continue;
    }

    // 4. Update intermediate state (downloading vs Copyarr transferring)
    const nextStatus =
      copyState.state === 'running' || copyState.state === 'queued' || copyState.state === 'done'
        ? 'transferring'
        : item.status;

    db.prepare(
      `UPDATE acquisitions
       SET status = ?,
           episode_file_count = ?,
           copyarr_job_state = COALESCE(?, copyarr_job_state),
           copyarr_done_at = COALESCE(copyarr_done_at, ?),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
    ).run(nextStatus, epFileCount, copyState.state, copyState.completedAt, item.id);
  }

  // Rebuild EPG schedules for any channels whose newly acquired show/movie just landed in Plex!
  for (const chId of channelsToRebuild) {
    const ch = db.prepare('SELECT * FROM tv_channels WHERE id = ?').get(chId) as TvChannelRow | undefined;
    if (ch && ch.enabled === 1) {
      await rebuildChannelSchedule(db, ch, { preserveCurrentSlot: true, fetchFn });
    }
  }

  // Stage B: Season-by-Season Syndication Lookahead (>= 75% aired -> queue Season N+1!)
  let nextSeasonsPlanned = 0;
  if (settings.sonarr_url && settings.sonarr_api_key) {
    const readySeasons = db
      .prepare(
        `SELECT * FROM acquisitions
         WHERE media_kind = 'tv_season' AND status = 'ready' AND episode_count > 0`,
      )
      .all() as AcquisitionRow[];

    for (const s of readySeasons) {
      const nextNum = s.season_number + 1;
      const alreadyExists = db
        .prepare(
          `SELECT 1 FROM acquisitions WHERE media_kind = 'tv_season' AND external_id = ? AND season_number = ?`,
        )
        .get(s.external_id, nextNum);
      if (alreadyExists) continue;

      const sPad = `S${String(s.season_number).padStart(2, '0')}E`;
      const airedCount = (
        db
          .prepare(
            `SELECT COUNT(DISTINCT title) as c FROM schedule_slots
             WHERE item_type = 'plex_movie'
               AND title LIKE ?
               AND start_time <= ?`,
          )
          .get(`${s.title} ${sPad}%`, now.toISOString()) as { c: number }
      ).c;

      if (airedCount >= Math.ceil(s.episode_count * 0.75) && s.arr_item_id) {
        const series = await getSonarrSeriesById(
          settings.sonarr_url,
          settings.sonarr_api_key,
          s.arr_item_id,
          fetchFn,
        );
        const nextSeasonMeta = (series?.seasons ?? []).find((x) => x.seasonNumber === nextNum);
        const nextEpCount =
          nextSeasonMeta?.statistics?.totalEpisodeCount ?? nextSeasonMeta?.statistics?.episodeCount ?? 0;
        if (nextSeasonMeta && nextEpCount > 0) {
          const info = db
            .prepare(
              `INSERT OR IGNORE INTO acquisitions
                (media_kind, tv_channel_id, title, year, external_id, season_number, arr_item_id, status, episode_count, rationale)
               VALUES ('tv_season', ?, ?, ?, ?, ?, ?, 'planned', ?, ?)`,
            )
            .run(
              s.tv_channel_id,
              s.title,
              s.year,
              s.external_id,
              nextNum,
              s.arr_item_id,
              nextEpCount,
              `Auto-queued Season ${nextNum} after airing ${airedCount}/${s.episode_count} episodes of Season ${s.season_number}`,
            );
          if (info.changes > 0) nextSeasonsPlanned++;
        }
      }
    }
  }

  // Stage C: Auto-Pilot Dispatch (ONLY runs when `acq_auto_download === true`!)
  let dispatched = 0;
  if (settings.acq_auto_download) {
    const planned = db
      .prepare(`SELECT * FROM acquisitions WHERE status = 'planned' ORDER BY id ASC`)
      .all() as AcquisitionRow[];
    for (const p of planned) {
      const budget = computeAcquisitionsBudget(db, now);
      if (budget.remainingBytes <= 0) break;
      if (p.media_kind === 'tv_season' && budget.activeSeasons >= budget.maxActiveSeasons) continue;
      if (p.media_kind === 'movie' && budget.moviesThisWeek >= budget.maxWeeklyMovies) continue;

      const grabRes = await grabPlannedAcquisition(db, p.id, fetchFn).catch((err) => ({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }));
      if (grabRes.ok) dispatched++;
    }
  }

  return {
    checked: inFlight.length,
    promotedReady,
    stalled,
    nextSeasonsPlanned,
    dispatched,
  };
}

export async function addManualAcquisitionPlan(
  db: DB,
  params: {
    mediaKind: 'tv_season' | 'movie';
    query: string;
    seasonNumber?: number;
    channelId?: number | null;
  },
  fetchFn: typeof fetch = fetch,
): Promise<{ ok: boolean; acquisition?: AcquisitionWithChannel; error?: string }> {
  const settings = getSettings(db);
  const q = params.query.trim();
  if (!q) return { ok: false, error: 'Title query is required.' };

  if (params.mediaKind === 'tv_season') {
    if (!settings.sonarr_url || !settings.sonarr_api_key) {
      return { ok: false, error: 'Configure Sonarr URL and API key first.' };
    }
    const results = await lookupSonarrSeries(settings.sonarr_url, settings.sonarr_api_key, q, fetchFn);
    const match = results[0];
    if (!match?.tvdbId) return { ok: false, error: `No TV series found matching "${q}".` };

    const seasonNum = Math.max(1, Math.round(Number(params.seasonNumber ?? 1)));
    const sMeta = (match.seasons ?? []).find((s) => s.seasonNumber === seasonNum);
    if (!sMeta) return { ok: false, error: `${match.title} does not have Season ${seasonNum}.` };

    const existingList = await listSonarrSeries(settings.sonarr_url, settings.sonarr_api_key, fetchFn);
    const existing = existingList.find((s) => s.tvdbId === match.tvdbId);
    const epCount = sMeta.statistics?.totalEpisodeCount ?? sMeta.statistics?.episodeCount ?? 0;

    db.prepare(
      `INSERT INTO acquisitions
        (media_kind, tv_channel_id, title, year, external_id, season_number, arr_item_id, status, episode_count, rationale)
       VALUES ('tv_season', ?, ?, ?, ?, ?, ?, 'planned', ?, ?)
       ON CONFLICT(media_kind, external_id, season_number) DO UPDATE SET
         tv_channel_id = COALESCE(excluded.tv_channel_id, acquisitions.tv_channel_id),
         updated_at = CURRENT_TIMESTAMP`,
    ).run(
      params.channelId ?? null,
      match.title,
      match.year ?? null,
      match.tvdbId,
      seasonNum,
      existing?.id ?? null,
      epCount,
      `Manual syndication request (Season ${seasonNum} only)`,
    );

    const row = listAcquisitions(db).find(
      (a) => a.media_kind === 'tv_season' && a.external_id === match.tvdbId && a.season_number === seasonNum,
    );
    return { ok: true, acquisition: row };
  }

  if (!settings.radarr_url || !settings.radarr_api_key) {
    return { ok: false, error: 'Configure Radarr URL and API key first.' };
  }
  const results = await lookupRadarrMovie(settings.radarr_url, settings.radarr_api_key, q, fetchFn);
  const match = results[0];
  if (!match?.tmdbId) return { ok: false, error: `No movie found matching "${q}".` };

  const existingList = await listRadarrMovies(settings.radarr_url, settings.radarr_api_key, fetchFn);
  const existing = existingList.find((m) => m.tmdbId === match.tmdbId);

  db.prepare(
    `INSERT INTO acquisitions
      (media_kind, tv_channel_id, title, year, external_id, season_number, arr_item_id, status, episode_count, rationale)
     VALUES ('movie', ?, ?, ?, ?, 0, ?, 'planned', 1, 'Manual cinema request')
     ON CONFLICT(media_kind, external_id, season_number) DO UPDATE SET
       tv_channel_id = COALESCE(excluded.tv_channel_id, acquisitions.tv_channel_id),
       updated_at = CURRENT_TIMESTAMP`,
  ).run(params.channelId ?? null, match.title, match.year ?? null, match.tmdbId, existing?.id ?? null);

  const row = listAcquisitions(db).find(
    (a) => a.media_kind === 'movie' && a.external_id === match.tmdbId,
  );
  return { ok: true, acquisition: row };
}
