import { useEffect, useState } from 'react';
import { Sparkles, Check, X, Trash2, Plus, AlertTriangle } from 'lucide-react';
import { api } from '../api';
import type { DirectorDraft, DirectorProposedChannel, YoutubeSource } from '../types';

interface DirectorPanelProps {
  sources: YoutubeSource[];
  onApplied: (message: string) => Promise<void>;
}

export function DirectorPanel({ sources, onApplied }: DirectorPanelProps) {
  const [open, setOpen] = useState(false);
  const [llmEnabled, setLlmEnabled] = useState(true);
  const [draft, setDraft] = useState<DirectorDraft | null>(null);
  const [editedChannels, setEditedChannels] = useState<DirectorProposedChannel[]>([]);
  const [enrichmentNote, setEnrichmentNote] = useState<string | null>(null);
  const [busy, setBusy] = useState<'propose' | 'apply' | 'discard' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [targetChannels, setTargetChannels] = useState<number>(35);

  const sourceMap = new Map(sources.map((s) => [s.id, s]));

  const loadState = async () => {
    try {
      const [settings, draftData] = await Promise.all([api.getSettings(), api.getDirectorDrafts()]);
      setLlmEnabled(settings.llm_provider !== 'disabled');
      const params = new URLSearchParams(window.location.search);
      const requestedId = Number(params.get('draft'));
      const matched =
        Number.isInteger(requestedId) && requestedId > 0
          ? draftData.drafts.find((d) => d.id === requestedId && d.status === 'pending')
          : null;
      const target = matched ?? draftData.latestPending;
      if (target) {
        setDraft(target);
        setEditedChannels(target.channels);
        setOpen(true);
      } else {
        setDraft(null);
        setEditedChannels([]);
      }
    } catch {
      // ignore initial load errors
    }
  };

  useEffect(() => {
    void loadState();
  }, []);

  const handlePropose = async () => {
    setBusy('propose');
    setError(null);
    setEnrichmentNote(null);
    try {
      const res = await api.proposeDirectorLineup(targetChannels);
      setDraft(res.draft);
      setEditedChannels(res.draft.channels);
      setEnrichmentNote(
        `Analyzed ${res.enrichment.totalEnabled} subscription(s) (${res.enrichment.polledCount} with polled video titles). Live M3U/XMLTV is unchanged until you click Apply Lineup.`,
      );
      setOpen(true);
    } catch (err) {
      let msg = err instanceof Error ? err.message : 'Failed to generate proposal';
      try {
        const parsed = JSON.parse(msg) as { error?: string };
        if (parsed.error) msg = parsed.error;
      } catch {
        // plain string
      }
      setError(msg);
      setOpen(true);
    } finally {
      setBusy(null);
    }
  };

  const handleApply = async () => {
    if (!draft) return;
    setBusy('apply');
    setError(null);
    try {
      const res = await api.applyDirectorDraft(draft.id, editedChannels);
      setDraft(null);
      setEditedChannels([]);
      setOpen(false);
      await onApplied(
        `Applied TV Director lineup (${res.schedule.channelsScheduled} channels, ${res.schedule.slotsCreated} EPG slots generated).`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to apply lineup');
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
      setDraft(null);
      setEditedChannels([]);
      setEnrichmentNote(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to discard draft');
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

  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-sky-950 text-sky-400 ring-1 ring-sky-800/70">
            <Sparkles className="h-4 w-4" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-semibold text-slate-100">AI TV Director</h3>
              {draft && (
                <span className="rounded-full bg-amber-950/80 px-2 py-0.5 text-[11px] font-medium text-amber-300 ring-1 ring-amber-700/60">
                  {draft.kind === 'ratings_review' ? 'Ratings Review' : 'Pending'} Draft #{draft.id}
                </span>
              )}
            </div>
            <p className="text-xs text-slate-400">
              Propose an editable cable lineup sorted by energy & pacing — nothing goes live until you approve.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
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
          LLM provider is currently disabled. Configure an AI provider in Settings to use Suggest Lineup (manual channel editing below works anytime).
        </div>
      )}

      {error && (
        <div className="rounded-lg border border-rose-900/60 bg-rose-950/40 px-3 py-2 text-xs text-rose-200">
          {error}
        </div>
      )}

      {open && draft && (
        <div className="space-y-4 border-t border-slate-800 pt-4">
          {enrichmentNote && <div className="text-xs text-slate-400">{enrichmentNote}</div>}

          {/* Director Memo */}
          {draft.director_memo && (
            <div className="rounded-lg border border-sky-900/60 bg-sky-950/30 p-3.5">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-sky-400">
                {draft.kind === 'ratings_review' ? '14-Day Ratings Memo' : "Director's Pitch Memo"}
              </div>
              <p className="mt-1 text-sm text-slate-200 whitespace-pre-line">{draft.director_memo}</p>
            </div>
          )}

          {/* Editable Proposed Channels */}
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

                  {/* Per-channel flags & broadcast window */}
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

                  {/* Assigned subscriptions chips + reassign picker */}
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

          {/* Approve / Discard Actions */}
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
        </div>
      )}
    </div>
  );
}
