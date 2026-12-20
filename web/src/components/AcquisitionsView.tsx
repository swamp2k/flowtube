import { useCallback, useEffect, useState } from 'react';
import {
  ShieldCheck,
  ShieldAlert,
  Sparkles,
  Download,
  RefreshCw,
  Search,
  Trash2,
  Film,
  Tv,
  Plus,
  CheckCircle2,
  PauseCircle,
  PlayCircle,
} from 'lucide-react';
import { api } from '../api';
import type {
  AcquisitionItem,
  AcquisitionsOverviewResponse,
  ArrIndexerInfo,
  ArrQualityProfileInfo,
  TvChannel,
} from '../types';

function formatGb(bytes: number): string {
  if (!bytes || bytes <= 0) return '—';
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function statusBadge(item: AcquisitionItem) {
  switch (item.status) {
    case 'planned':
      return (
        <span className="inline-flex items-center rounded-full border border-slate-300 bg-slate-100 px-2.5 py-0.5 text-[11px] font-semibold text-slate-700">
          Planned (Safe)
        </span>
      );
    case 'searching':
    case 'downloading':
      return (
        <span className="inline-flex items-center rounded-full border border-blue-300 bg-blue-50 px-2.5 py-0.5 text-[11px] font-semibold text-blue-800">
          Downloading
        </span>
      );
    case 'transferring':
      return (
        <span className="inline-flex items-center rounded-full border border-indigo-300 bg-indigo-50 px-2.5 py-0.5 text-[11px] font-semibold text-indigo-800">
          Copyarr ({item.copyarr_job_state ?? 'sync'})
        </span>
      );
    case 'indexing':
      return (
        <span className="inline-flex items-center rounded-full border border-amber-300 bg-amber-50 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800">
          Plex Indexing
        </span>
      );
    case 'ready':
      return (
        <span className="inline-flex items-center gap-1 rounded-full border border-emerald-300 bg-emerald-50 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-800">
          <CheckCircle2 className="h-3 w-3" /> On Air
        </span>
      );
    case 'stalled':
      return (
        <span className="inline-flex items-center rounded-full border border-red-300 bg-red-50 px-2.5 py-0.5 text-[11px] font-semibold text-red-800">
          Stalled
        </span>
      );
    default:
      return (
        <span className="inline-flex items-center rounded-full border border-slate-300 bg-slate-100 px-2.5 py-0.5 text-[11px] font-semibold text-slate-600">
          {item.status}
        </span>
      );
  }
}

export function AcquisitionsView({ onOpenSettings }: { onOpenSettings?: () => void }) {
  const [overview, setOverview] = useState<AcquisitionsOverviewResponse | null>(null);
  const [sonarrIndexers, setSonarrIndexers] = useState<ArrIndexerInfo[]>([]);
  const [radarrIndexers, setRadarrIndexers] = useState<ArrIndexerInfo[]>([]);
  const [sonarrProfiles, setSonarrProfiles] = useState<ArrQualityProfileInfo[]>([]);
  const [radarrProfiles, setRadarrProfiles] = useState<ArrQualityProfileInfo[]>([]);
  const [plexChannels, setPlexChannels] = useState<TvChannel[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'info' | 'good' | 'bad'; text: string } | null>(null);

  // Manual plan form
  const [manualKind, setManualKind] = useState<'tv_season' | 'movie'>('tv_season');
  const [manualQuery, setManualQuery] = useState('');
  const [manualSeason, setManualSeason] = useState(1);
  const [manualChannelId, setManualChannelId] = useState<number | ''>('');

  const refresh = useCallback(async () => {
    try {
      const [ov, chs] = await Promise.all([api.getAcquisitions(), api.getChannels()]);
      setOverview(ov);
      const pChs = chs.filter(
        (c) => c.channel_mode === 'plex_247' || c.post_prime_source === 'plex_library_genre',
      );
      setPlexChannels(pChs);
      if (ov.settings.sonarrConfigured) {
        void api.getSonarrIndexers().then(setSonarrIndexers).catch(() => {});
        void api.getSonarrProfiles().then(setSonarrProfiles).catch(() => {});
      }
      if (ov.settings.radarrConfigured) {
        void api.getRadarrIndexers().then(setRadarrIndexers).catch(() => {});
        void api.getRadarrProfiles().then(setRadarrProfiles).catch(() => {});
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const parseErr = (err: unknown): string => {
    const raw = err instanceof Error ? err.message : String(err);
    try {
      const parsed = JSON.parse(raw) as { error?: string };
      return parsed.error || raw;
    } catch {
      return raw;
    }
  };

  const updateQualityProfile = async (kind: 'sonarr' | 'radarr', profileId: number) => {
    const patch =
      kind === 'sonarr'
        ? { sonarr_quality_profile_id: profileId }
        : { radarr_quality_profile_id: profileId };
    await api.updateSettings(patch);
    await refresh();
  };

  const toggleAllowedIndexer = async (kind: 'sonarr' | 'radarr', indexerId: number) => {
    if (!overview) return;
    const current =
      kind === 'sonarr'
        ? overview.settings.sonarrAllowedIndexerIds
        : overview.settings.radarrAllowedIndexerIds;
    const next = current.includes(indexerId)
      ? current.filter((id) => id !== indexerId)
      : [...current, indexerId];
    const patch =
      kind === 'sonarr'
        ? { sonarr_allowed_indexer_ids: next.join(',') }
        : { radarr_allowed_indexer_ids: next.join(',') };
    await api.updateSettings(patch);
    await refresh();
  };

  const toggleAutoDownload = async () => {
    if (!overview) return;
    const nextAuto = !overview.settings.acq_auto_download;
    setBusyAction('toggle-auto');
    try {
      await api.updateSettings({
        acq_auto_download: nextAuto,
        acq_enabled: nextAuto ? true : overview.settings.acq_enabled,
      });
      setNotice({
        tone: nextAuto ? 'good' : 'info',
        text: nextAuto
          ? 'Live Auto-Pilot Downloads enabled — FlowTube will only grab from your checked Allowed Public Indexers within your 200 GB budget.'
          : 'Paused (Safe Dry-Run Mode) — Scouting and "Test Public Search" stay active, zero downloads will start automatically.',
      });
      await refresh();
    } catch (err) {
      setNotice({ tone: 'bad', text: parseErr(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleScout = async (mode: 'both' | 'tv' | 'movies') => {
    setBusyAction(`scout-${mode}`);
    setNotice(null);
    try {
      const res = await api.scoutAcquisitions(mode);
      setNotice({
        tone: 'good',
        text: `Director planned ${res.plannedTv} Season-1 TV show(s) and ${res.plannedMovies} movie(s)${
          res.autoDispatched > 0 ? ` (${res.autoDispatched} auto-dispatched)` : ' in Safe Dry-Run mode'
        }. Click "Test Public Search" on any row to verify its public-tracker release!`,
      });
      await refresh();
    } catch (err) {
      setNotice({ tone: 'bad', text: parseErr(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleManualAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualQuery.trim()) return;
    setBusyAction('manual');
    setNotice(null);
    try {
      const res = await api.addManualAcquisition({
        mediaKind: manualKind,
        query: manualQuery.trim(),
        seasonNumber: manualKind === 'tv_season' ? manualSeason : 0,
        channelId: manualChannelId === '' ? null : Number(manualChannelId),
      });
      setManualQuery('');
      setNotice({
        tone: 'good',
        text: `Planned "${res.acquisition?.title}"${
          manualKind === 'tv_season' ? ` (Season ${manualSeason} only)` : ''
        } — click "Test Public Search" to verify public-tracker availability without downloading.`,
      });
      await refresh();
    } catch (err) {
      setNotice({ tone: 'bad', text: parseErr(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const handlePreviewPublic = async (item: AcquisitionItem) => {
    setBusyAction(`preview-${item.id}`);
    setNotice(null);
    try {
      const res = await api.previewPublicAcquisition(item.id);
      const a = res.acquisition;
      setNotice({
        tone: 'good',
        text: `Public Release Verified for ${item.title}: "${a?.release_title}" via ${a?.indexer_name} (${
          a?.seeders ?? 0
        } seeders · ${formatGb(a?.size_bytes ?? 0)}) — ${
          res.blockedPrivateCount ?? 0
        } non-whitelisted/private tracker release(s) blocked. Nothing downloaded yet!`,
      });
      await refresh();
    } catch (err) {
      setNotice({ tone: 'bad', text: parseErr(err) });
      await refresh();
    } finally {
      setBusyAction(null);
    }
  };

  const handleGrab = async (item: AcquisitionItem) => {
    setBusyAction(`grab-${item.id}`);
    setNotice(null);
    try {
      const res = await api.grabAcquisition(item.id);
      setNotice({
        tone: 'good',
        text: `Sent "${res.acquisition?.release_title}" (${res.acquisition?.indexer_name}) to download client! FlowTube will watch Copyarr -> Plex automatically.`,
      });
      await refresh();
    } catch (err) {
      setNotice({ tone: 'bad', text: parseErr(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleTick = async () => {
    setBusyAction('tick');
    setNotice(null);
    try {
      const res = await api.tickAcquisitions();
      setNotice({
        tone: 'info',
        text: `Pipeline checked ${res.checked} active item(s): ${res.promotedReady} newly ready in Plex, ${res.nextSeasonsPlanned} next season(s) queued, ${res.stalled} stalled.`,
      });
      await refresh();
    } catch (err) {
      setNotice({ tone: 'bad', text: parseErr(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleDelete = async (id: number) => {
    await api.deleteAcquisition(id);
    await refresh();
  };

  if (loading || !overview) {
    return <div className="text-sm text-slate-500">Loading Acquisitions Desk…</div>;
  }

  const { settings, budget, copyarr, items } = overview;

  return (
    <div className="space-y-6">
      {/* Header & Safe Mode Toggle */}
      <div className="flex flex-col gap-4 border-b-2 border-[#18181b] pb-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="flex items-center gap-2.5">
            <h2 className="text-2xl font-extrabold tracking-tight text-[#18181b]">
              Director’s Acquisitions Desk
            </h2>
            {settings.acq_auto_download ? (
              <span className="inline-flex items-center gap-1 rounded-full border border-emerald-300 bg-emerald-50 px-3 py-0.5 text-xs font-bold text-emerald-800">
                <PlayCircle className="h-3.5 w-3.5" /> Auto-Pilot Live
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-50 px-3 py-0.5 text-xs font-bold text-amber-900">
                <PauseCircle className="h-3.5 w-3.5" /> Downloads Paused (Dry-Run Safe)
              </span>
            )}
          </div>
          <p className="mt-1 text-sm text-[#52525b]">
            Season-by-season TV syndicator &amp; Friday Night Movie Scout — watches Sonarr/Radarr → Copyarr → Plex two steps ahead.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={() => void toggleAutoDownload()}
            disabled={busyAction === 'toggle-auto'}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-bold transition ${
              settings.acq_auto_download
                ? 'border border-amber-400 bg-amber-100 text-amber-950 hover:bg-amber-200'
                : 'bg-emerald-700 text-white hover:bg-emerald-800'
            }`}
          >
            {settings.acq_auto_download ? (
              <>
                <PauseCircle className="h-4 w-4" /> Pause Auto-Downloads
              </>
            ) : (
              <>
                <PlayCircle className="h-4 w-4" /> Enable Live Auto-Downloads
              </>
            )}
          </button>
          {onOpenSettings && (
            <button
              onClick={onOpenSettings}
              className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              Connection &amp; Budget Settings
            </button>
          )}
        </div>
      </div>

      {notice && (
        <div
          className={`rounded-lg border px-4 py-3 text-sm font-medium ${
            notice.tone === 'good'
              ? 'border-emerald-300 bg-emerald-50 text-emerald-900'
              : notice.tone === 'bad'
                ? 'border-red-300 bg-red-50 text-red-900'
                : 'border-blue-300 bg-blue-50 text-blue-900'
          }`}
        >
          {notice.text}
        </div>
      )}

      {/* Budget & Copyarr Pipeline Bar */}
      <div className="grid gap-3 sm:grid-cols-4">
        <div className="rounded-xl border border-slate-300 bg-white p-4">
          <div className="text-xs font-semibold uppercase tracking-wider text-slate-500">
            Active TV Seasons
          </div>
          <div className="mt-1 text-2xl font-extrabold text-slate-900">
            {budget.activeSeasons} / {budget.maxActiveSeasons}
          </div>
          <div className="mt-0.5 text-xs text-slate-500">1 full season at a time · +1 at 75%</div>
        </div>

        <div className="rounded-xl border border-slate-300 bg-white p-4">
          <div className="text-xs font-semibold uppercase tracking-wider text-slate-500">
            Friday Movies (7d)
          </div>
          <div className="mt-1 text-2xl font-extrabold text-slate-900">
            {budget.moviesThisWeek} / {budget.maxWeeklyMovies}
          </div>
          <div className="mt-0.5 text-xs text-slate-500">Weekly cinema acquisitions</div>
        </div>

        <div className="rounded-xl border border-slate-300 bg-white p-4">
          <div className="text-xs font-semibold uppercase tracking-wider text-slate-500">
            FlowTube Disk Budget
          </div>
          <div className="mt-1 text-2xl font-extrabold text-slate-900">
            {budget.usedGb} / {budget.maxBudgetGb} GB
          </div>
          <div className="mt-0.5 text-xs text-slate-500">
            Stall fallback after {settings.acq_stall_timeout_hours}h
          </div>
        </div>

        <div className="rounded-xl border border-slate-300 bg-white p-4">
          <div className="text-xs font-semibold uppercase tracking-wider text-slate-500">
            Copyarr Pipeline
          </div>
          <div className="mt-1 text-2xl font-extrabold text-slate-900">
            {copyarr.reachable ? `Queue: ${copyarr.queueJobs}` : 'Offline'}
          </div>
          <div className="mt-0.5 text-xs text-slate-500">
            {copyarr.reachable
              ? `${copyarr.doneJobs} completed seedbox transfers`
              : 'Configure Copyarr URL in Settings'}
          </div>
        </div>
      </div>

      {/* Public-Tracker Isolation Shield (How FlowTube protects Private Trackers) */}
      <div className="rounded-xl border border-slate-300 bg-white p-5 space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2 text-sm font-bold text-slate-900">
              <ShieldCheck className="h-4 w-4 text-emerald-700" />
              Public-Tracker-Only Shield (Fail-Closed Indexer Whitelist)
            </div>
            <p className="mt-1 text-xs text-slate-600">
              FlowTube registers shows &amp; movies in Sonarr/Radarr as <strong>Unmonitored</strong> (so background RSS &amp; private trackers never touch them) and only grabs releases from the checked <strong>Allowed Public Indexers</strong> below. Leave private trackers (like Superbits &amp; IPTorrents) unchecked!
            </p>
          </div>
        </div>

        <div className="grid gap-4 md:grid-cols-2">
          {/* Sonarr Indexers */}
          <div className="rounded-lg border border-slate-200 bg-[#faf9f6] p-3.5">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-bold uppercase tracking-wider text-slate-700">
                Sonarr Indexers (:8989)
              </span>
              <span className="text-[11px] font-semibold text-slate-500">
                {settings.sonarrAllowedIndexerIds.length} allowed
              </span>
            </div>
            <div className="mb-3 flex items-center justify-between gap-2 rounded border border-slate-200 bg-white px-2.5 py-1.5">
              <label className="text-[11px] font-semibold text-slate-600">Quality Profile</label>
              <select
                value={settings.sonarrQualityProfileId}
                onChange={(e) => void updateQualityProfile('sonarr', Number(e.target.value) || 0)}
                className="rounded border border-slate-300 bg-white px-2 py-1 text-xs font-medium text-slate-900"
              >
                <option value={0}>Auto (HD - 720p/1080p)</option>
                {sonarrProfiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
            {sonarrIndexers.length === 0 ? (
              <p className="text-xs text-slate-500">No Sonarr indexers loaded yet.</p>
            ) : (
              <div className="space-y-1.5">
                {sonarrIndexers.map((idx) => {
                  const checked = settings.sonarrAllowedIndexerIds.includes(idx.id);
                  return (
                    <label
                      key={idx.id}
                      className="flex items-center justify-between rounded border border-slate-200 bg-white px-2.5 py-1.5 text-xs"
                    >
                      <span className="flex items-center gap-2 font-medium text-slate-800">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => void toggleAllowedIndexer('sonarr', idx.id)}
                        />
                        {idx.name}
                      </span>
                      {idx.likelyPrivate ? (
                        <span className="inline-flex items-center gap-1 rounded bg-red-100 px-1.5 py-0.5 text-[10px] font-bold text-red-800">
                          <ShieldAlert className="h-3 w-3" /> PRIVATE
                        </span>
                      ) : (
                        <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-bold text-emerald-800">
                          PUBLIC
                        </span>
                      )}
                    </label>
                  );
                })}
              </div>
            )}
          </div>

          {/* Radarr Indexers */}
          <div className="rounded-lg border border-slate-200 bg-[#faf9f6] p-3.5">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-bold uppercase tracking-wider text-slate-700">
                Radarr Indexers (:7878)
              </span>
              <span className="text-[11px] font-semibold text-slate-500">
                {settings.radarrAllowedIndexerIds.length} allowed
              </span>
            </div>
            <div className="mb-3 flex items-center justify-between gap-2 rounded border border-slate-200 bg-white px-2.5 py-1.5">
              <label className="text-[11px] font-semibold text-slate-600">Quality Profile</label>
              <select
                value={settings.radarrQualityProfileId}
                onChange={(e) => void updateQualityProfile('radarr', Number(e.target.value) || 0)}
                className="rounded border border-slate-300 bg-white px-2 py-1 text-xs font-medium text-slate-900"
              >
                <option value={0}>Auto (HD - 720p/1080p)</option>
                {radarrProfiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
            {radarrIndexers.length === 0 ? (
              <p className="text-xs text-slate-500">No Radarr indexers loaded yet.</p>
            ) : (
              <div className="space-y-1.5">
                {radarrIndexers.map((idx) => {
                  const checked = settings.radarrAllowedIndexerIds.includes(idx.id);
                  return (
                    <label
                      key={idx.id}
                      className="flex items-center justify-between rounded border border-slate-200 bg-white px-2.5 py-1.5 text-xs"
                    >
                      <span className="flex items-center gap-2 font-medium text-slate-800">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => void toggleAllowedIndexer('radarr', idx.id)}
                        />
                        {idx.name}
                      </span>
                      {idx.likelyPrivate ? (
                        <span className="inline-flex items-center gap-1 rounded bg-red-100 px-1.5 py-0.5 text-[10px] font-bold text-red-800">
                          <ShieldAlert className="h-3 w-3" /> PRIVATE
                        </span>
                      ) : (
                        <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-bold text-emerald-800">
                          PUBLIC
                        </span>
                      )}
                    </label>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Director Scout + Manual Plan Controls */}
      <div className="rounded-xl border border-slate-300 bg-white p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() => void handleScout('both')}
              disabled={busyAction !== null}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#1d4ed8] px-3.5 py-2 text-xs font-bold text-white hover:bg-[#1e40af] disabled:opacity-50"
            >
              <Sparkles className="h-3.5 w-3.5" />
              {busyAction === 'scout-both' ? 'Scouting…' : 'AI Director: Scout TV + Friday Movies'}
            </button>
            <button
              onClick={() => void handleScout('tv')}
              disabled={busyAction !== null}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50"
            >
              <Tv className="h-3.5 w-3.5" /> Scout TV Seasons
            </button>
            <button
              onClick={() => void handleScout('movies')}
              disabled={busyAction !== null}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50"
            >
              <Film className="h-3.5 w-3.5" /> Scout Friday Movies
            </button>
          </div>

          <button
            onClick={() => void handleTick()}
            disabled={busyAction !== null}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-[#faf9f6] px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${busyAction === 'tick' ? 'animate-spin' : ''}`} />
            Sync Copyarr &amp; Plex Status
          </button>
        </div>

        <form onSubmit={(e) => void handleManualAdd(e)} className="flex flex-wrap items-end gap-2 border-t border-slate-200 pt-4">
          <div>
            <label className="block text-[11px] font-semibold text-slate-600">Type</label>
            <select
              value={manualKind}
              onChange={(e) => setManualKind(e.target.value as 'tv_season' | 'movie')}
              className="mt-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
            >
              <option value="tv_season">TV Series (1 Season)</option>
              <option value="movie">Feature Film</option>
            </select>
          </div>

          <div className="min-w-[200px] flex-1">
            <label className="block text-[11px] font-semibold text-slate-600">Show or Movie Title</label>
            <input
              type="text"
              value={manualQuery}
              onChange={(e) => setManualQuery(e.target.value)}
              placeholder="e.g. Supernatural, The X-Files, The Matrix..."
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900"
            />
          </div>

          {manualKind === 'tv_season' && (
            <div className="w-24">
              <label className="block text-[11px] font-semibold text-slate-600">Season</label>
              <input
                type="number"
                min={1}
                max={40}
                value={manualSeason}
                onChange={(e) => setManualSeason(Math.max(1, Number(e.target.value) || 1))}
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
              />
            </div>
          )}

          <div>
            <label className="block text-[11px] font-semibold text-slate-600">Target Channel</label>
            <select
              value={manualChannelId}
              onChange={(e) => setManualChannelId(e.target.value ? Number(e.target.value) : '')}
              className="mt-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
            >
              <option value="">Auto Plex Channel</option>
              {plexChannels.map((c) => (
                <option key={c.id} value={c.id}>
                  #{c.channel_number} {c.name}
                </option>
              ))}
            </select>
          </div>

          <button
            type="submit"
            disabled={busyAction !== null || !manualQuery.trim()}
            className="inline-flex items-center gap-1 rounded-lg bg-[#18181b] px-3.5 py-1.5 text-xs font-bold text-white hover:bg-[#27272a] disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" /> Plan Item (No Download)
          </button>
        </form>
      </div>

      {/* Acquisitions Queue Table */}
      <div className="overflow-hidden rounded-xl border border-slate-300 bg-white">
        <div className="border-b border-slate-200 bg-[#faf9f6] px-4 py-3 text-xs font-bold uppercase tracking-wider text-slate-700">
          Acquisitions Pipeline ({items.length})
        </div>
        {items.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-500">
            No acquisitions planned yet. Click <strong>AI Director: Scout TV + Friday Movies</strong> or add a title like <em>Supernatural</em> above to test a Dry-Run Public Search!
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-[#faf9f6] text-[11px] font-bold uppercase text-slate-600">
                <tr>
                  <th className="px-4 py-2.5">Target</th>
                  <th className="px-4 py-2.5">Show / Movie</th>
                  <th className="px-4 py-2.5">Stage</th>
                  <th className="px-4 py-2.5">Verified Public Release</th>
                  <th className="px-4 py-2.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {items.map((item) => (
                  <tr key={item.id} className="hover:bg-slate-50/80">
                    <td className="px-4 py-3 font-bold text-slate-800 whitespace-nowrap">
                      {item.channel_number ? `#${item.channel_number} ${item.channel_name}` : 'Plex Pool'}
                    </td>
                    <td className="px-4 py-3">
                      <div className="font-bold text-slate-900">
                        {item.title} {item.year ? `(${item.year})` : ''}
                        {item.media_kind === 'tv_season' && (
                          <span className="ml-1.5 rounded bg-blue-100 px-1.5 py-0.5 text-[10px] font-extrabold text-blue-900">
                            Season {item.season_number}
                            {item.episode_count > 0 ? ` · ${item.episode_file_count}/${item.episode_count} eps` : ''}
                          </span>
                        )}
                      </div>
                      {item.rationale && (
                        <div className="mt-0.5 text-[11px] text-slate-500">{item.rationale}</div>
                      )}
                      {item.last_error && (
                        <div className="mt-1 text-[11px] font-medium text-red-700">{item.last_error}</div>
                      )}
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap">{statusBadge(item)}</td>
                    <td className="px-4 py-3">
                      {item.release_title ? (
                        <div>
                          <div className="font-medium text-slate-900 truncate max-w-xs" title={item.release_title}>
                            {item.release_title}
                          </div>
                          <div className="mt-0.5 flex items-center gap-2 text-[11px] text-emerald-800 font-semibold">
                            <span>✓ {item.indexer_name}</span>
                            <span>· {item.seeders ?? 0} seeders</span>
                            <span>· {formatGb(item.size_bytes)}</span>
                          </div>
                        </div>
                      ) : (
                        <span className="text-slate-400">Not searched yet</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        {(item.status === 'planned' || item.status === 'stalled') && (
                          <>
                            <button
                              onClick={() => void handlePreviewPublic(item)}
                              disabled={busyAction !== null}
                              className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-50"
                              title="Verify complete public-tracker release without downloading"
                            >
                              <Search className="h-3 w-3" />
                              {busyAction === `preview-${item.id}` ? 'Checking…' : 'Test Public Search'}
                            </button>
                            <button
                              onClick={() => void handleGrab(item)}
                              disabled={busyAction !== null}
                              className="inline-flex items-center gap-1 rounded bg-emerald-700 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-emerald-800 disabled:opacity-50"
                              title="Grab strictly from checked Allowed Public Indexers"
                            >
                              <Download className="h-3 w-3" />
                              {busyAction === `grab-${item.id}` ? 'Grabbing…' : 'Grab'}
                            </button>
                          </>
                        )}
                        <button
                          onClick={() => void handleDelete(item.id)}
                          className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-700"
                          title="Remove from list"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
