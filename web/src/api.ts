import type {
  AcquisitionItem,
  AcquisitionsOverviewResponse,
  AppSettings,
  ArrIndexerInfo,
  ArrQualityProfileInfo,
  DirectorDraft,
  DirectorProposedChannel,
  EpgGuideResponse,
  RatingsReviewResponse,
  ScoutJobState,
  ScoutedChannelProposal,
  StatusResponse,
  TvChannel,
  YoutubeChannelSearchResult,
  YoutubeSource,
} from './types';

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {};
  if (init?.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(path, {
    ...init,
    headers: { ...headers, ...(init?.headers as Record<string, string> | undefined) },
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(body || `HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

export const api = {
  getStatus: () => request<StatusResponse>('/api/status'),
  getSettings: () => request<AppSettings>('/api/settings'),
  updateSettings: (patch: Partial<AppSettings>) =>
    request<AppSettings>('/api/settings', { method: 'PUT', body: JSON.stringify(patch) }),

  getSources: () => request<YoutubeSource[]>('/api/sources'),
  searchSources: (q: string) =>
    request<YoutubeChannelSearchResult[]>(`/api/sources/search?q=${encodeURIComponent(q)}`),
  addSource: (ytChannelId: string, name: string) =>
    request<{ added: number; total: number }>('/api/sources', {
      method: 'POST',
      body: JSON.stringify({ ytChannelId, name }),
    }),
  importSources: (mode: 'json' | 'csv' | 'urls', content: string) =>
    request<{ added: number; total: number; failed: string[] }>('/api/sources/import', {
      method: 'POST',
      body: JSON.stringify({ mode, content }),
    }),
  updateSource: (id: number, patch: { enabled?: boolean; name?: string }) =>
    request<YoutubeSource>(`/api/sources/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteSource: (id: number) =>
    request<{ deleted: boolean }>(`/api/sources/${id}`, { method: 'DELETE' }),
  pollAllSources: () =>
    request<{ polled: number; added: number; errors: string[] }>('/api/sources/poll', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  pollSource: (id: number) =>
    request<{ fetched: number; added: number }>(`/api/sources/${id}/poll`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  pruneShorts: (verifyBorderline = true) =>
    request<{
      scanned: number;
      pruned: number;
      affectedSources: number;
      schedule: { channelsScheduled: number; slotsCreated: number };
    }>('/api/sources/prune-shorts', {
      method: 'POST',
      body: JSON.stringify({ verifyBorderline }),
    }),
  getEpgGuide: () => request<EpgGuideResponse>('/api/epg/guide'),
  prewarmChannel: (channelId: number) =>
    request<{ ok: boolean; warmed: number[] }>(`/api/stream/${channelId}/prewarm`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  getChannels: () => request<TvChannel[]>('/api/channels'),
  createChannel: (payload: Record<string, unknown>) =>
    request<TvChannel>('/api/channels', { method: 'POST', body: JSON.stringify(payload) }),
  updateChannel: (id: number, payload: Record<string, unknown>) =>
    request<TvChannel>(`/api/channels/${id}`, { method: 'PUT', body: JSON.stringify(payload) }),
  deleteChannel: (id: number) =>
    request<{ deleted: boolean }>(`/api/channels/${id}`, { method: 'DELETE' }),
  uploadChannelLogo: async (id: number, file: File) => {
    const form = new FormData();
    form.append('file', file);
    const res = await fetch(`/api/channels/${id}/logo`, {
      method: 'POST',
      body: form,
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(text || `Upload failed (${res.status})`);
    }
    return (await res.json()) as { ok: true; logo_url: string };
  },
  deleteChannelLogo: (id: number) =>
    request<{ ok: true; logo_url: null }>(`/api/channels/${id}/logo`, { method: 'DELETE' }),

  addDaypart: (channelId: number, payload: Record<string, unknown>) =>
    request(`/api/channels/${channelId}/dayparts`, { method: 'POST', body: JSON.stringify(payload) }),
  deleteDaypart: (daypartId: number) =>
    request(`/api/dayparts/${daypartId}`, { method: 'DELETE' }),

  rebuildSchedule: (preserveCurrentSlot = false) =>
    request<{ channelsScheduled: number; slotsCreated: number }>('/api/schedule/rebuild', {
      method: 'POST',
      body: JSON.stringify({ preserveCurrentSlot }),
    }),

  testJellyfin: (url: string, apiKey: string) =>
    request<{ ok: boolean; serverName?: string; version?: string; error?: string }>(
      '/api/jellyfin/test',
      { method: 'POST', body: JSON.stringify({ url, apiKey }) },
    ),
  getJellyfinLibraries: () => request<Array<{ id: string; name: string }>>('/api/jellyfin/libraries'),
  getJellyfinGenres: (libraryId?: string) =>
    request<string[]>(`/api/jellyfin/genres${libraryId ? `?libraryId=${encodeURIComponent(libraryId)}` : ''}`),
  getJellyfinPlaylists: () => request<Array<{ id: string; name: string }>>('/api/jellyfin/playlists'),

  testPlex: (url: string, token: string) =>
    request<{ ok: boolean; serverName?: string; version?: string; error?: string }>(
      '/api/plex/test',
      { method: 'POST', body: JSON.stringify({ url, token }) },
    ),
  getPlexLibraries: () => request<Array<{ id: string; name: string; type: string }>>('/api/plex/libraries'),
  getPlexGenres: (libraryId?: string) =>
    request<string[]>(`/api/plex/genres${libraryId ? `?libraryId=${encodeURIComponent(libraryId)}` : ''}`),
  getPlexPlaylists: () => request<Array<{ id: string; name: string }>>('/api/plex/playlists'),

  proposeDirectorLineup: (targetChannels?: number) =>
    request<{
      ok: true;
      draft: DirectorDraft;
      enrichment: { totalEnabled: number; polledCount: number };
    }>('/api/director/propose', {
      method: 'POST',
      body: JSON.stringify(targetChannels ? { targetChannels } : {}),
    }),
  getDirectorDrafts: () =>
    request<{ drafts: DirectorDraft[]; latestPending: DirectorDraft | null }>('/api/director/drafts'),
  applyDirectorDraft: (id: number, channels: DirectorProposedChannel[]) =>
    request<{ draft: DirectorDraft; schedule: { channelsScheduled: number; slotsCreated: number } }>(
      `/api/director/drafts/${id}/apply`,
      { method: 'POST', body: JSON.stringify({ channels }) },
    ),
  startScoutChannel: (topic: string, tempoHint: 'auto' | 'evergreen' | 'news_desk' = 'auto') =>
    request<ScoutJobState>('/api/director/scout', {
      method: 'POST',
      body: JSON.stringify({ topic, tempoHint }),
    }),
  getScoutJob: (jobId: string) => request<ScoutJobState>(`/api/director/scout/${encodeURIComponent(jobId)}`),
  applyScoutDraft: (id: number, scoutChannel: Partial<ScoutedChannelProposal>) =>
    request<{
      draft: DirectorDraft;
      channel: TvChannel;
      sourcesAdded: number;
      videosPolled: number;
      filterResult: { allowed: number; rejected: number; skippedDisabled: boolean; errors: string[] };
      slotsCreated: number;
      pollErrors: string[];
    }>(`/api/director/drafts/${id}/apply`, {
      method: 'POST',
      body: JSON.stringify({ scoutChannel }),
    }),
  evaluateChannelFilter: (channelId: number, forceReevaluate = true) =>
    request<{
      channelsEvaluated: number;
      candidates: number;
      allowed: number;
      rejected: number;
      batches: number;
      errors: string[];
      skippedDisabled: boolean;
      slotsCreated: number;
    }>(`/api/channels/${channelId}/filter-eval`, {
      method: 'POST',
      body: JSON.stringify({ forceReevaluate }),
    }),
  discardDirectorDraft: (id: number) =>
    request<{ draft: DirectorDraft }>(`/api/director/drafts/${id}/discard`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  runDirectorReviewNow: () =>
    request<RatingsReviewResponse>('/api/director/review', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  testPaseo: (host: string, password = '') =>
    request<{ ok: boolean; daemonVersion?: string; providers?: string[]; error?: string }>(
      '/api/llm/paseo/test',
      { method: 'POST', body: JSON.stringify({ host, password }) },
    ),

  // Acquisitions Desk (Sonarr + Radarr + Copyarr)
  testSonarr: (url?: string, apiKey?: string) =>
    request<{ ok: boolean; version?: string; indexers?: ArrIndexerInfo[]; error?: string }>(
      '/api/sonarr/test',
      { method: 'POST', body: JSON.stringify({ url, apiKey }) },
    ),
  getSonarrIndexers: () => request<ArrIndexerInfo[]>('/api/sonarr/indexers'),
  getSonarrProfiles: () => request<ArrQualityProfileInfo[]>('/api/sonarr/profiles'),
  testRadarr: (url?: string, apiKey?: string) =>
    request<{ ok: boolean; version?: string; indexers?: ArrIndexerInfo[]; error?: string }>(
      '/api/radarr/test',
      { method: 'POST', body: JSON.stringify({ url, apiKey }) },
    ),
  getRadarrIndexers: () => request<ArrIndexerInfo[]>('/api/radarr/indexers'),
  getRadarrProfiles: () => request<ArrQualityProfileInfo[]>('/api/radarr/profiles'),
  testCopyarr: (url?: string) =>
    request<{ reachable: boolean; scanning: boolean; queueJobs: number; doneJobs: number; error?: string }>(
      '/api/copyarr/test',
      { method: 'POST', body: JSON.stringify({ url }) },
    ),
  getAcquisitions: () => request<AcquisitionsOverviewResponse>('/api/acquisitions'),
  scoutAcquisitions: (mode: 'both' | 'tv' | 'movies' = 'both', customPrompt = '') =>
    request<{
      ok: boolean;
      plannedTv: number;
      plannedMovies: number;
      addedIds: number[];
      autoDispatched: number;
      error?: string;
    }>('/api/acquisitions/scout', {
      method: 'POST',
      body: JSON.stringify({ mode, customPrompt }),
    }),
  addManualAcquisition: (payload: {
    mediaKind: 'tv_season' | 'movie';
    query: string;
    seasonNumber?: number;
    channelId?: number | null;
  }) =>
    request<{ ok: boolean; acquisition?: AcquisitionItem; error?: string }>(
      '/api/acquisitions/manual',
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  tickAcquisitions: () =>
    request<{
      checked: number;
      promotedReady: number;
      stalled: number;
      nextSeasonsPlanned: number;
      dispatched: number;
    }>('/api/acquisitions/tick', { method: 'POST', body: JSON.stringify({}) }),
  previewPublicAcquisition: (id: number) =>
    request<{
      ok: boolean;
      acquisition?: AcquisitionItem;
      mode?: string;
      blockedPrivateCount?: number;
      error?: string;
    }>(`/api/acquisitions/${id}/preview-public`, { method: 'POST', body: JSON.stringify({}) }),
  grabAcquisition: (id: number) =>
    request<{ ok: boolean; acquisition?: AcquisitionItem; error?: string }>(
      `/api/acquisitions/${id}/grab`,
      { method: 'POST', body: JSON.stringify({}) },
    ),
  deleteAcquisition: (id: number) =>
    request<{ deleted: boolean }>(`/api/acquisitions/${id}`, { method: 'DELETE' }),
};
