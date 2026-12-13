import { useEffect, useState } from 'react';
import {
  Sparkles,
  Check,
  X,
  Trash2,
  Plus,
  AlertTriangle,
  Compass,
  ChevronDown,
  ChevronRight,
  ListVideo,
  Tv,
  Radio,
} from 'lucide-react';
import { api } from '../api';
import type {
  ChannelTempo,
  DirectorDraft,
  DirectorProposedChannel,
  ScoutJobState,
  ScoutedChannelProposal,
  YoutubeSource,
} from '../types';

interface DirectorPanelProps {
  sources: YoutubeSource[];
  onApplied: (message: string) => Promise<void>;
}

function toDatetimeLocalValue(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function DirectorPanel({ sources, onApplied }: DirectorPanelProps) {
  const [open, setOpen] = useState(false);
  const [llmEnabled, setLlmEnabled] = useState(true);
  const [pendingDrafts, setPendingDrafts] = useState<DirectorDraft[]>([]);
  const [draft, setDraft] = useState<DirectorDraft | null>(null);
  const [editedChannels, setEditedChannels] = useState<DirectorProposedChannel[]>([]);
  const [editedScout, setEditedScout] = useState<ScoutedChannelProposal | null>(null);
  const [expandedSources, setExpandedSources] = useState<Record<string, boolean>>({});
  const [enrichmentNote, setEnrichmentNote] = useState<string | null>(null);
  const [busy, setBusy] = useState<'propose' | 'apply' | 'discard' | 'scout' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [targetChannels, setTargetChannels] = useState<number>(35);

  // Scout New Channel drawer state
  const [scoutOpen, setScoutOpen] = useState(false);
  const [scoutTopic, setScoutTopic] = useState('');
  const [scoutTempoHint, setScoutTempoHint] = useState<'auto' | 'evergreen' | 'news_desk'>('auto');
  const [scoutJob, setScoutJob] = useState<ScoutJobState | null>(null);

  const sourceMap = new Map(sources.map((s) => [s.id, s]));

  const selectDraft = (target: DirectorDraft | null) => {
    setDraft(target);
    if (!target) {
      setEditedChannels([]);
      setEditedScout(null);
      return;
    }
    if (target.kind === 'scout_channel' && target.scout) {
      setEditedScout(target.scout.channel);
      setEditedChannels([]);
      const initialExpanded: Record<string, boolean> = {};
      for (const s of target.scout.channel.sources.slice(0, 2)) {
        initialExpanded[s.yt_channel_id] = true;
      }
      setExpandedSources(initialExpanded);
    } else {
      setEditedChannels(target.channels);
      setEditedScout(null);
    }
  };

  const loadState = async (preferredDraftId?: number) => {
    try {
      const [settings, draftData] = await Promise.all([api.getSettings(), api.getDirectorDrafts()]);
      setLlmEnabled(settings.llm_provider !== 'disabled');
      const pending = draftData.drafts.filter((d) => d.status === 'pending');
      setPendingDrafts(pending);

      const params = new URLSearchParams(window.location.search);
      const requestedId = preferredDraftId ?? Number(params.get('draft'));
      const matched =
        Number.isInteger(requestedId) && requestedId > 0
          ? pending.find((d) => d.id === requestedId) ?? null
          : null;
      const target = matched ?? draftData.latestPending;
      if (target) {
        selectDraft(target);
        setOpen(true);
      } else {
        selectDraft(null);
      }
    } catch {
      // ignore initial load errors
    }
  };

  useEffect(() => {
    void loadState();
  }, []);

  // Poll active async Scout job until completion or failure
  useEffect(() => {
    if (!scoutJob || scoutJob.status === 'completed' || scoutJob.status === 'failed') {
      return;
    }
    const timer = window.setInterval(async () => {
      try {
        const next = await api.getScoutJob(scoutJob.jobId);
        setScoutJob(next);
        if (next.status === 'completed') {
          setBusy(null);
          if (next.draftId) {
            await loadState(next.draftId);
            setScoutOpen(false);
          }
        } else if (next.status === 'failed') {
          setBusy(null);
          setError(next.error || 'Channel scout failed');
        }
      } catch (err) {
        setBusy(null);
        setError(err instanceof Error ? err.message : 'Lost connection to scout job');
        setScoutJob(null);
      }
    }, 1500);

    return () => window.clearInterval(timer);
  }, [scoutJob?.jobId, scoutJob?.status]);

  const extractErrMsg = (err: unknown, fallback: string): string => {
    let msg = err instanceof Error ? err.message : fallback;
    try {
      const parsed = JSON.parse(msg) as { error?: string };
      if (parsed.error) msg = parsed.error;
    } catch {
      // plain string
    }
    return msg;
  };

  const handlePropose = async () => {
    setBusy('propose');
    setError(null);
    setEnrichmentNote(null);
    try {
      const res = await api.proposeDirectorLineup(targetChannels);
      await loadState(res.draft.id);
      setEnrichmentNote(
        `Analyzed ${res.enrichment.totalEnabled} subscription(s) (${res.enrichment.polledCount} with polled video titles). Live M3U/XMLTV is unchanged until you click Apply Lineup.`,
      );
      setOpen(true);
    } catch (err) {
      setError(extractErrMsg(err, 'Failed to generate proposal'));
      setOpen(true);
    } finally {
      setBusy(null);
    }
  };

  const handleStartScout = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!scoutTopic.trim()) return;
    setBusy('scout');
    setError(null);
    setEnrichmentNote(null);
    try {
      const job = await api.startScoutChannel(scoutTopic.trim(), scoutTempoHint);
      setScoutJob(job);
    } catch (err) {
      setBusy(null);
      setError(extractErrMsg(err, 'Failed to start channel scout'));
    }
  };

  const handleApply = async () => {
    if (!draft) return;
    setBusy('apply');
    setError(null);
    try {
      if (draft.kind === 'scout_channel' && editedScout) {
        const res = await api.applyScoutDraft(draft.id, editedScout);
        setScoutJob(null);
        setScoutTopic('');
        await loadState();
        setOpen(false);
        const filterNote = res.filterResult.skippedDisabled
          ? ''
          : `, Show Bible kept ${res.filterResult.allowed}/${res.filterResult.allowed + res.filterResult.rejected}`;
        await onApplied(
          `Added Channel ${res.channel.channel_number} (${res.channel.name}): ${res.sourcesAdded} new source(s), ${res.videosPolled} video(s) polled${filterNote}, ${res.slotsCreated} EPG slots built.`,
        );
      } else {
        const res = await api.applyDirectorDraft(draft.id, editedChannels);
        await loadState();
        setOpen(false);
        await onApplied(
          `Applied TV Director lineup (${res.schedule.channelsScheduled} channels, ${res.schedule.slotsCreated} EPG slots generated).`,
        );
      }
    } catch (err) {
      setError(extractErrMsg(err, 'Failed to apply draft'));
    } finally {
      setBusy(null);
    }
  };

  const handleDiscard = async () => {
    if (!draft) return;
    setBusy('discard');
    setError(null);
    try {
      await api.discardDirectorDraft(draft.id);
      setEnrichmentNote(null);
      await loadState();
    } catch (err) {
      setError(extractErrMsg(err, 'Failed to discard draft'));
    } finally {
      setBusy(null);
    }
  };

  const updateChannel = (index: number, patch: Partial<DirectorProposedChannel>) => {
    setEditedChannels((prev) => prev.map((ch, i) => (i === index ? { ...ch, ...patch } : ch)));
  };

  const removeChannel = (index: number) => {
    setEditedChannels((prev) => prev.filter((_, i) => i !== index));
  };

  const removeSourceFromChannel = (chIndex: number, sourceId: number) => {
    setEditedChannels((prev) =>
      prev.map((ch, i) =>
        i === chIndex ? { ...ch, source_ids: ch.source_ids.filter((id) => id !== sourceId) } : ch,
      ),
    );
  };

  const addSourceToChannel = (chIndex: number, sourceId: number) => {
    if (!sourceId) return;
    setEditedChannels((prev) =>
      prev.map((ch, i) =>
        i === chIndex && !ch.source_ids.includes(sourceId)
          ? { ...ch, source_ids: [...ch.source_ids, sourceId] }
          : ch,
      ),
    );
  };

  const toggleScoutSource = (ytChannelId: string) => {
    setEditedScout((prev) =>
      prev
        ? {
            ...prev,
            sources: prev.sources.map((s) =>
              s.yt_channel_id === ytChannelId ? { ...s, selected: !s.selected } : s,
            ),
          }
        : prev,
    );
  };

  const selectedScoutCount = editedScout
    ? editedScout.sources.filter((s) => s.selected).length
    : 0;

  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-sky-950 text-sky-400 ring-1 ring-sky-800/70">
            <Sparkles className="h-4 w-4" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold text-slate-100">AI TV Director</h3>
              {draft && (
                <span className="rounded-full bg-amber-950/80 px-2 py-0.5 text-[11px] font-medium text-amber-300 ring-1 ring-amber-700/60">
                  {draft.kind === 'scout_channel'
                    ? 'Scout Channel'
                    : draft.kind === 'ratings_review'
                      ? 'Ratings Review'
                      : 'Pending'}{' '}
                  Draft #{draft.id}
                </span>
              )}
            </div>
            <p className="text-xs text-slate-400">
              Scout new topic channels from scratch or organize subscriptions by energy & pacing — nothing goes live until you approve.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setScoutOpen((s) => !s)}
            disabled={busy !== null && busy !== 'scout'}
            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-700/70 bg-emerald-950/50 px-3.5 py-1.5 text-xs font-medium text-emerald-300 hover:bg-emerald-900/50 disabled:opacity-50"
          >
            <Compass className={`h-3.5 w-3.5 ${busy === 'scout' ? 'animate-spin' : ''}`} />
            Scout New Channel
          </button>

          <label className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-950/70 px-2.5 py-1 text-xs text-slate-300">
            <span className="text-slate-400">Target</span>
            <input
              type="number"
              min={8}
              max={50}
              value={targetChannels}
              onChange={(e) => setTargetChannels(Math.max(8, Math.min(50, Number(e.target.value) || 35)))}
              className="w-12 bg-transparent text-center font-mono text-sky-400 focus:outline-none"
            />
            <span className="text-slate-400">ch</span>
          </label>
          {draft && (
            <button
              type="button"
              onClick={() => setOpen((o) => !o)}
              className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
            >
              {open ? 'Hide Draft' : 'Review Draft'}
            </button>
          )}
          <button
            type="button"
            onClick={() => void handlePropose()}
            disabled={busy !== null}
            className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-50"
          >
            <Sparkles className={`h-3.5 w-3.5 ${busy === 'propose' ? 'animate-spin' : ''}`} />
            {busy === 'propose' ? 'Directing Lineup…' : 'Suggest Lineup'}
          </button>
        </div>
      </div>

      {!llmEnabled && (
        <div className="flex items-center gap-2 rounded-lg border border-amber-900/60 bg-amber-950/30 px-3 py-2 text-xs text-amber-200">
          <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
          LLM provider is currently disabled. Configure an AI provider in Settings to use Scout New Channel or Suggest Lineup.
        </div>
      )}

      {/* Scout New Channel Drawer */}
      {scoutOpen && (
        <form
          onSubmit={(e) => void handleStartScout(e)}
          className="rounded-xl border border-emerald-800/60 bg-slate-950/80 p-4 space-y-3"
        >
          <div className="flex items-center justify-between gap-2">
            <div>
              <h4 className="text-sm font-semibold text-emerald-300">Scout a Specialty Channel</h4>
              <p className="text-xs text-slate-400">
                Describe a niche hobby or live event. The AI Director discovers creators & targeted playlists, writes a Show Bible, and stages a draft for your review.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setScoutOpen(false)}
              className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-[240px] flex-1">
              <label className="block text-xs text-slate-400">Channel Pitch / Topic</label>
              <input
                type="text"
                value={scoutTopic}
                onChange={(e) => setScoutTopic(e.target.value)}
                placeholder='e.g. "Motorcycle Travels", "Summer Olympics 2026", "Classic Woodworking"'
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-100 placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs text-slate-400">Tempo</label>
              <select
                value={scoutTempoHint}
                onChange={(e) => setScoutTempoHint(e.target.value as 'auto' | 'evergreen' | 'news_desk')}
                className="mt-1 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-100"
              >
                <option value="auto">Auto (Director chooses)</option>
                <option value="evergreen">Evergreen (timeless rotation)</option>
                <option value="news_desk">News Desk / Live Event (newest first)</option>
              </select>
            </div>

            <button
              type="submit"
              disabled={busy !== null || !scoutTopic.trim() || !llmEnabled}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
            >
              <Compass className={`h-4 w-4 ${busy === 'scout' ? 'animate-spin' : ''}`} />
              {busy === 'scout' ? 'Scouting…' : 'Start Scout'}
            </button>
          </div>

          {scoutJob && scoutJob.status !== 'completed' && scoutJob.status !== 'failed' && (
            <div className="space-y-1.5 pt-1">
              <div className="flex items-center justify-between text-xs text-emerald-300">
                <span>{scoutJob.step}</span>
                <span className="font-mono">{scoutJob.progressPct}%</span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                <div
                  className="h-full rounded-full bg-emerald-500 transition-all duration-500"
                  style={{ width: `${scoutJob.progressPct}%` }}
                />
              </div>
            </div>
          )}
        </form>
      )}

      {error && (
        <div className="rounded-lg border border-rose-900/60 bg-rose-950/40 px-3 py-2 text-xs text-rose-200">
          {error}
        </div>
      )}

      {open && draft && (
        <div className="space-y-4 border-t border-slate-800 pt-4">
          {pendingDrafts.length > 1 && (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="text-slate-400">Pending Drafts:</span>
              {pendingDrafts.map((d) => (
                <button
                  key={d.id}
                  type="button"
                  onClick={() => selectDraft(d)}
                  className={`rounded-full border px-2.5 py-0.5 font-medium transition ${
                    d.id === draft.id
                      ? 'border-sky-500 bg-sky-950/60 text-sky-300'
                      : 'border-slate-700 bg-slate-900 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  #{d.id}{' '}
                  {d.kind === 'scout_channel'
                    ? `Scout: ${d.scout?.channel.name ?? 'Channel'}`
                    : d.kind === 'ratings_review'
                      ? 'Ratings Review'
                      : 'Lineup'}
                </button>
              ))}
            </div>
          )}

          {enrichmentNote && <div className="text-xs text-slate-400">{enrichmentNote}</div>}

          {/* Director Memo */}
          {draft.director_memo && (
            <div className="rounded-lg border border-sky-900/60 bg-sky-950/30 p-3.5">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-sky-400">
                {draft.kind === 'scout_channel'
                  ? "Director's Scouting Memo"
                  : draft.kind === 'ratings_review'
                    ? '14-Day Ratings Memo'
                    : "Director's Pitch Memo"}
              </div>
              <p className="mt-1 text-sm text-slate-200 whitespace-pre-line">{draft.director_memo}</p>
            </div>
          )}

          {/* Scout Channel Draft Editor */}
          {draft.kind === 'scout_channel' && editedScout && (
            <div className="space-y-4 rounded-xl border border-emerald-900/50 bg-slate-950/70 p-4">
              {editedScout.target_channel_id && (
                <div className="rounded-lg border border-sky-800/60 bg-sky-950/40 px-3 py-2 text-xs text-sky-200">
                  Overnight Scout discovered additional creators to append to existing channel{' '}
                  <strong>
                    CH {editedScout.channel_number} · {editedScout.name}
                  </strong>
                  . Existing channels and sources will be preserved.
                </div>
              )}

              <div className="grid gap-3 sm:grid-cols-4">
                <div>
                  <label className="block text-xs text-slate-400">Ch #</label>
                  <input
                    type="number"
                    min={1}
                    disabled={Boolean(editedScout.target_channel_id)}
                    value={editedScout.channel_number}
                    onChange={(e) =>
                      setEditedScout((p) => (p ? { ...p, channel_number: Number(e.target.value) } : p))
                    }
                    className="mt-1 w-full rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 font-mono text-sm text-sky-400 disabled:opacity-60"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="block text-xs text-slate-400">Channel Name</label>
                  <input
                    type="text"
                    disabled={Boolean(editedScout.target_channel_id)}
                    value={editedScout.name}
                    onChange={(e) =>
                      setEditedScout((p) => (p ? { ...p, name: e.target.value } : p))
                    }
                    className="mt-1 w-full rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-sm font-medium text-slate-100 disabled:opacity-60"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-400">Channel Tempo</label>
                  <select
                    value={editedScout.channel_tempo}
                    onChange={(e) =>
                      setEditedScout((p) =>
                        p ? { ...p, channel_tempo: e.target.value as ChannelTempo } : p,
                      )
                    }
                    className="mt-1 w-full rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-sm text-slate-100"
                  >
                    <option value="evergreen">Evergreen</option>
                    <option value="news_desk">News Desk (newest first)</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs text-slate-400">
                  Show Bible (per-channel editorial Airs / Cuts rule)
                </label>
                <textarea
                  rows={2}
                  value={editedScout.show_bible}
                  onChange={(e) =>
                    setEditedScout((p) => (p ? { ...p, show_bible: e.target.value } : p))
                  }
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-100 placeholder-slate-500"
                />
              </div>

              <div className="grid gap-3 sm:grid-cols-4 text-xs">
                <div>
                  <label className="block text-slate-400">Max Video Age (hours)</label>
                  <input
                    type="number"
                    min={1}
                    placeholder="No limit"
                    value={editedScout.max_video_age_hours ?? ''}
                    onChange={(e) =>
                      setEditedScout((p) =>
                        p
                          ? {
                              ...p,
                              max_video_age_hours: e.target.value ? Number(e.target.value) : null,
                            }
                          : p,
                      )
                    }
                    className="mt-1 w-full rounded border border-slate-700 bg-slate-900 px-2 py-1 text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-slate-400">Event Expires At (optional)</label>
                  <input
                    type="datetime-local"
                    value={toDatetimeLocalValue(editedScout.expires_at)}
                    onChange={(e) =>
                      setEditedScout((p) =>
                        p
                          ? {
                              ...p,
                              expires_at: e.target.value
                                ? new Date(e.target.value).toISOString()
                                : null,
                            }
                          : p,
                      )
                    }
                    className="mt-1 w-full rounded border border-slate-700 bg-slate-900 px-2 py-1 text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-slate-400">Repeat Cooldown (h)</label>
                  <input
                    type="number"
                    min={0}
                    value={editedScout.repeat_cooldown_hours}
                    onChange={(e) =>
                      setEditedScout((p) =>
                        p
                          ? { ...p, repeat_cooldown_hours: Math.max(0, Number(e.target.value) || 0) }
                          : p,
                      )
                    }
                    className="mt-1 w-full rounded border border-slate-700 bg-slate-900 px-2 py-1 text-slate-100"
                  />
                </div>
                <div className="flex flex-col justify-end gap-1.5">
                  <label className="inline-flex items-center gap-1.5 text-slate-300">
                    <input
                      type="checkbox"
                      checked={editedScout.overnight_scout_enabled}
                      onChange={(e) =>
                        setEditedScout((p) =>
                          p ? { ...p, overnight_scout_enabled: e.target.checked } : p,
                        )
                      }
                    />
                    Overnight Re-Scout
                  </label>
                  <label className="inline-flex items-center gap-1.5 text-slate-300">
                    <input
                      type="checkbox"
                      checked={editedScout.rewrite_titles}
                      onChange={(e) =>
                        setEditedScout((p) => (p ? { ...p, rewrite_titles: e.target.checked } : p))
                      }
                    />
                    Rewrite Titles
                  </label>
                </div>
              </div>

              {/* Proposed Sources + Playlist Badge + Sample Pass/Reject Preview */}
              <div className="space-y-2">
                <div className="flex items-center justify-between text-xs text-slate-300">
                  <span className="font-semibold uppercase tracking-wide text-slate-400">
                    Proposed Sources ({selectedScoutCount} of {editedScout.sources.length} selected)
                  </span>
                </div>

                <div className="space-y-2">
                  {editedScout.sources.map((src) => {
                    const isExpanded = Boolean(expandedSources[src.yt_channel_id]);
                    const passedCount = src.sample_titles.filter((t) => t.decision === 'allow').length;
                    const cutCount = src.sample_titles.filter((t) => t.decision === 'reject').length;

                    return (
                      <div
                        key={src.yt_channel_id}
                        className={`rounded-lg border p-3 transition ${
                          src.selected
                            ? 'border-slate-700 bg-slate-900/70'
                            : 'border-slate-800/70 bg-slate-950/50 opacity-60'
                        }`}
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <label className="flex flex-1 cursor-pointer items-start gap-2.5">
                            <input
                              type="checkbox"
                              checked={src.selected}
                              onChange={() => toggleScoutSource(src.yt_channel_id)}
                              className="mt-1"
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="text-sm font-medium text-slate-100">{src.name}</span>
                                {src.source_type === 'playlist' ? (
                                  <span className="inline-flex items-center gap-1 rounded-full bg-violet-950/80 px-2 py-0.5 text-[10px] font-semibold text-violet-300 ring-1 ring-violet-700/60">
                                    <ListVideo className="h-3 w-3" />
                                    Targeted Playlist{src.playlist_title ? `: ${src.playlist_title}` : ''}
                                  </span>
                                ) : (
                                  <span className="inline-flex items-center gap-1 rounded-full bg-sky-950/80 px-2 py-0.5 text-[10px] font-semibold text-sky-300 ring-1 ring-sky-700/60">
                                    <Tv className="h-3 w-3" />
                                    Full Channel
                                  </span>
                                )}
                              </div>
                              {src.rationale && (
                                <p className="mt-0.5 text-xs text-slate-400">{src.rationale}</p>
                              )}
                            </div>
                          </label>

                          {src.sample_titles.length > 0 && (
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedSources((prev) => ({
                                  ...prev,
                                  [src.yt_channel_id]: !prev[src.yt_channel_id],
                                }))
                              }
                              className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-950 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-800"
                            >
                              {isExpanded ? (
                                <ChevronDown className="h-3 w-3" />
                              ) : (
                                <ChevronRight className="h-3 w-3" />
                              )}
                              <span>
                                {passedCount} air / {cutCount} cut
                              </span>
                            </button>
                          )}
                        </div>

                        {isExpanded && src.sample_titles.length > 0 && (
                          <div className="mt-2.5 space-y-1 border-t border-slate-800 pt-2">
                            {src.sample_titles.map((sample) => (
                              <div
                                key={sample.yt_video_id}
                                className="flex flex-wrap items-center justify-between gap-2 text-xs"
                              >
                                <div className="flex min-w-0 flex-1 items-center gap-2">
                                  <span
                                    className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${
                                      sample.decision === 'allow'
                                        ? 'bg-emerald-950 text-emerald-300 ring-1 ring-emerald-700/50'
                                        : 'bg-rose-950 text-rose-300 ring-1 ring-rose-700/50'
                                    }`}
                                  >
                                    {sample.decision === 'allow' ? 'Airs' : 'Cut'}
                                  </span>
                                  <span
                                    className={`truncate ${
                                      sample.decision === 'reject'
                                        ? 'text-slate-500 line-through'
                                        : 'text-slate-200'
                                    }`}
                                  >
                                    {sample.title}
                                  </span>
                                </div>
                                {sample.reason && (
                                  <span className="text-[11px] text-slate-500">{sample.reason}</span>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 border-t border-slate-800 pt-3">
                <button
                  type="button"
                  onClick={() => void handleDiscard()}
                  disabled={busy !== null}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-2 text-xs font-medium text-slate-300 hover:bg-slate-700 disabled:opacity-50"
                >
                  <X className="h-3.5 w-3.5" />
                  Discard
                </button>
                <button
                  type="button"
                  onClick={() => void handleApply()}
                  disabled={busy !== null || selectedScoutCount === 0 || !editedScout.name.trim()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                >
                  <Radio className="h-4 w-4" />
                  {busy === 'apply'
                    ? 'Adding Channel & Polling…'
                    : editedScout.target_channel_id
                      ? 'Approve & Add Sources'
                      : 'Approve & Add Channel'}
                </button>
              </div>
            </div>
          )}

          {/* Standard Lineup / Ratings Review Channels Editor */}
          {draft.kind !== 'scout_channel' && (
            <>
              <div className="space-y-3">
                {editedChannels.map((ch, idx) => {
                  const unassignedForChannel = sources.filter((s) => !ch.source_ids.includes(s.id));
                  return (
                    <div
                      key={`${draft.id}-${idx}`}
                      className="rounded-lg border border-slate-800 bg-slate-950/70 p-3.5 space-y-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2 flex-1">
                          <input
                            type="number"
                            min={1}
                            value={ch.channel_number}
                            onChange={(e) => updateChannel(idx, { channel_number: Number(e.target.value) })}
                            className="w-20 rounded border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-xs text-sky-400"
                            title="Channel Number"
                          />
                          <input
                            type="text"
                            value={ch.name}
                            onChange={(e) => updateChannel(idx, { name: e.target.value })}
                            className="min-w-[160px] flex-1 rounded border border-slate-700 bg-slate-900 px-2.5 py-1 text-sm font-medium text-slate-100"
                            title="Channel Name"
                          />
                        </div>
                        <button
                          type="button"
                          onClick={() => removeChannel(idx)}
                          className="rounded border border-rose-900/60 p-1.5 text-rose-400 hover:bg-rose-950/60"
                          title="Remove channel from draft"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>

                      {(ch.vibe || ch.rationale) && (
                        <div className="text-xs text-slate-400">
                          {ch.vibe && <span className="font-medium text-slate-300">{ch.vibe}</span>}
                          {ch.vibe && ch.rationale && ' — '}
                          {ch.rationale}
                        </div>
                      )}

                      <div className="flex flex-wrap items-center gap-4 text-xs text-slate-300">
                        <label className="inline-flex items-center gap-1.5">
                          <input
                            type="checkbox"
                            checked={ch.rewrite_titles}
                            onChange={(e) => updateChannel(idx, { rewrite_titles: e.target.checked })}
                          />
                          Rewrite Titles
                        </label>
                        <label className="inline-flex items-center gap-1.5">
                          <input
                            type="checkbox"
                            checked={ch.loop_pool}
                            onChange={(e) => updateChannel(idx, { loop_pool: e.target.checked })}
                          />
                          Loop Pool
                        </label>
                        <label className="inline-flex items-center gap-1.5">
                          <span>Cooldown (h):</span>
                          <input
                            type="number"
                            min={0}
                            value={ch.repeat_cooldown_hours}
                            onChange={(e) =>
                              updateChannel(idx, { repeat_cooldown_hours: Math.max(0, Number(e.target.value)) })
                            }
                            className="w-16 rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-xs text-slate-100"
                          />
                        </label>
                        <label className="inline-flex items-center gap-1.5">
                          <span>Window:</span>
                          <input
                            type="time"
                            value={ch.broadcast_start_hour ?? ''}
                            onChange={(e) =>
                              updateChannel(idx, { broadcast_start_hour: e.target.value || null })
                            }
                            className="rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-xs text-slate-100"
                          />
                          <span>–</span>
                          <input
                            type="time"
                            value={ch.broadcast_end_hour ?? ''}
                            onChange={(e) =>
                              updateChannel(idx, { broadcast_end_hour: e.target.value || null })
                            }
                            className="rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-xs text-slate-100"
                          />
                        </label>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 pt-1">
                        {ch.source_ids.map((sid) => {
                          const src = sourceMap.get(sid);
                          return (
                            <span
                              key={sid}
                              className="inline-flex items-center gap-1 rounded-full border border-slate-700 bg-slate-900 px-2.5 py-0.5 text-[11px] text-slate-200"
                            >
                              {src ? src.name : `Source #${sid}`}
                              <button
                                type="button"
                                onClick={() => removeSourceFromChannel(idx, sid)}
                                className="text-slate-400 hover:text-rose-400"
                                title="Remove subscription"
                              >
                                <X className="h-3 w-3" />
                              </button>
                            </span>
                          );
                        })}
                        {unassignedForChannel.length > 0 && (
                          <select
                            defaultValue=""
                            onChange={(e) => {
                              addSourceToChannel(idx, Number(e.target.value));
                              e.currentTarget.value = '';
                            }}
                            className="rounded-full border border-dashed border-slate-700 bg-slate-900 px-2 py-0.5 text-[11px] text-slate-400"
                          >
                            <option value="">+ Add subscription…</option>
                            {unassignedForChannel.map((s) => (
                              <option key={s.id} value={s.id}>
                                {s.name}
                              </option>
                            ))}
                          </select>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800 pt-3">
                <button
                  type="button"
                  onClick={() =>
                    setEditedChannels((prev) => [
                      ...prev,
                      {
                        channel_number: Math.max(0, ...prev.map((c) => c.channel_number)) + 1,
                        name: 'New Channel',
                        vibe: '',
                        rewrite_titles: false,
                        loop_pool: true,
                        repeat_cooldown_hours: 24,
                        broadcast_start_hour: null,
                        broadcast_end_hour: null,
                        source_ids: [],
                        rationale: '',
                      },
                    ])
                  }
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Add Draft Channel
                </button>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleDiscard()}
                    disabled={busy !== null}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-2 text-xs font-medium text-slate-300 hover:bg-slate-700 disabled:opacity-50"
                  >
                    <X className="h-3.5 w-3.5" />
                    Discard
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleApply()}
                    disabled={busy !== null || editedChannels.length === 0}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                  >
                    <Check className="h-4 w-4" />
                    {busy === 'apply' ? 'Applying Lineup…' : 'Apply Lineup'}
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
