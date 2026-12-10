import { useEffect, useState } from 'react';
import { RefreshCw, Radio, Users, Tv, Copy, Check, Rss, Cpu } from 'lucide-react';
import { api } from '../api';
import { copyToClipboard } from '../utils/clipboard';
import type { StatusResponse } from '../types';

function formatTime(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function StatusView() {
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const load = async () => {
    try {
      const data = await api.getStatus();
      setStatus(data);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Failed to load status');
    }
  };

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 10000);
    return () => clearInterval(timer);
  }, []);

  const handleRebuild = async () => {
    setBusy('rebuild');
    setMessage(null);
    try {
      const res = await api.rebuildSchedule(false);
      setMessage(`Rebuilt 24h EPG: ${res.slotsCreated} slots across ${res.channelsScheduled} channel(s).`);
      await load();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Rebuild failed');
    } finally {
      setBusy(null);
    }
  };

  const handlePoll = async () => {
    setBusy('poll');
    setMessage(null);
    try {
      const res = await api.pollAllSources();
      setMessage(
        `Polled ${res.polled} feed(s), added ${res.added} new video(s).` +
          (res.errors.length ? ` (${res.errors.length} error(s))` : ''),
      );
      await load();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Poll failed');
    } finally {
      setBusy(null);
    }
  };

  const copyText = async (key: string, value: string) => {
    const ok = await copyToClipboard(value);
    if (ok) {
      setCopied(key);
      setTimeout(() => setCopied(null), 1500);
    }
  };

  const origin = window.location.origin;

  return (
    <div className="space-y-6">
      {/* Header actions */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-xl font-semibold text-slate-100">Live Guide & Status</h2>
            {status?.hardware && (
              <span
                className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium ${
                  status.hardware.active === 'nvenc'
                    ? 'bg-emerald-950/80 text-emerald-300 ring-1 ring-emerald-700/60'
                    : status.hardware.active === 'vaapi'
                      ? 'bg-sky-950/80 text-sky-300 ring-1 ring-sky-700/60'
                      : 'bg-slate-800 text-slate-300'
                }`}
              >
                <Cpu className="h-3 w-3" />
                {status.hardware.active === 'nvenc'
                  ? `NVENC${status.hardware.capabilities.gpuName ? ` · ${status.hardware.capabilities.gpuName}` : ''}`
                  : status.hardware.active === 'vaapi'
                    ? 'VAAPI HW'
                    : 'CPU (libx264)'}
              </span>
            )}
          </div>
          <p className="text-sm text-slate-400">
            Lazy on-demand streaming — unwatched channels use zero CPU.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={handlePoll}
            disabled={busy !== null}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-2 text-sm font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
          >
            <Rss className={`h-4 w-4 ${busy === 'poll' ? 'animate-spin' : ''}`} />
            {busy === 'poll' ? 'Polling…' : 'Poll Feeds'}
          </button>
          <button
            onClick={handleRebuild}
            disabled={busy !== null}
            className="inline-flex items-center gap-2 rounded-lg bg-sky-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-sky-500 disabled:opacity-50"
          >
            <RefreshCw className={`h-4 w-4 ${busy === 'rebuild' ? 'animate-spin' : ''}`} />
            {busy === 'rebuild' ? 'Rebuilding…' : 'Rebuild EPG'}
          </button>
        </div>
      </div>

      {message && (
        <div className="rounded-lg border border-sky-800/60 bg-sky-950/40 px-4 py-2.5 text-sm text-sky-200">
          {message}
        </div>
      )}

      {/* Summary metrics */}
      {status && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
            <div className="text-xs uppercase tracking-wide text-slate-400">Active Viewers</div>
            <div className="mt-1 flex items-center gap-2 text-2xl font-semibold text-slate-100">
              <Users className="h-5 w-5 text-emerald-400" />
              {status.stats.activeViewers}
            </div>
          </div>
          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
            <div className="text-xs uppercase tracking-wide text-slate-400">TV Channels</div>
            <div className="mt-1 text-2xl font-semibold text-slate-100">{status.stats.totalChannels}</div>
          </div>
          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
            <div className="text-xs uppercase tracking-wide text-slate-400">Subscriptions</div>
            <div className="mt-1 text-2xl font-semibold text-slate-100">{status.stats.totalSources}</div>
          </div>
          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
            <div className="text-xs uppercase tracking-wide text-slate-400">Cached Videos</div>
            <div className="mt-1 text-2xl font-semibold text-slate-100">
              {status.stats.totalVideos}
              <span className="ml-2 text-xs font-normal text-slate-400">
                ({status.stats.graveyardVideos} graveyard · {status.stats.blockedVideos} blocked)
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Tuner endpoints box */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
        <div className="mb-3 text-sm font-medium text-slate-200">Tuner & EPG Endpoints (Plex & Jellyfin)</div>
        <div className="grid gap-2 sm:grid-cols-3">
          {[
            { key: 'plex', label: 'Plex HDHomeRun Tuner', url: origin },
            { key: 'epg', label: 'XMLTV Guide (Plex & Jellyfin)', url: `${origin}/epg.xml` },
            { key: 'm3u', label: 'M3U Playlist (Jellyfin)', url: `${origin}/playlist.m3u` },
          ].map((item) => (
            <div
              key={item.key}
              className="flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/70 px-3 py-2"
            >
              <div className="min-w-0">
                <div className="text-xs text-slate-400">{item.label}</div>
                <div className="truncate font-mono text-xs text-slate-200">{item.url}</div>
              </div>
              <button
                onClick={() => copyText(item.key, item.url)}
                className="shrink-0 rounded p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
                title="Copy URL"
              >
                {copied === item.key ? <Check className="h-4 w-4 text-emerald-400" /> : <Copy className="h-4 w-4" />}
              </button>
            </div>
          ))}
        </div>
      </div>

      {/* Currently Airing Per Channel */}
      <div className="space-y-3">
        <h3 className="text-sm font-medium uppercase tracking-wide text-slate-400">On Air Now</h3>
        {!status || status.channels.length === 0 ? (
          <div className="rounded-xl border border-dashed border-slate-800 bg-slate-900/40 p-8 text-center text-sm text-slate-400">
            No TV channels yet. Import YouTube subscriptions in <strong>Subscriptions</strong>, create a channel in{' '}
            <strong>Channels</strong>, then click <strong>Rebuild EPG</strong>.
          </div>
        ) : (
          <div className="grid gap-3 md:grid-cols-2">
            {status.channels.map(({ channel, viewers, sourceCount, currentSlot, nextSlot }) => {
              const nowMs = new Date(status.now).getTime();
              let pct = 0;
              if (currentSlot) {
                const startMs = new Date(currentSlot.start_time).getTime();
                const endMs = new Date(currentSlot.end_time).getTime();
                pct = Math.min(100, Math.max(0, Math.round(((nowMs - startMs) / Math.max(1, endMs - startMs)) * 100)));
              }

              return (
                <div
                  key={channel.id}
                  className="rounded-xl border border-slate-800 bg-slate-900/70 p-4 transition hover:border-slate-700"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-2.5">
                      <span className="inline-flex h-8 w-10 items-center justify-center rounded-lg bg-slate-800 font-mono text-sm font-semibold text-sky-400">
                        {channel.channel_number}
                      </span>
                      <div>
                        <div className="font-medium text-slate-100">{channel.name}</div>
                        <div className="text-xs text-slate-400">{sourceCount} source(s)</div>
                      </div>
                    </div>
                    <span
                      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium ${
                        viewers > 0
                          ? 'bg-emerald-950/80 text-emerald-300 ring-1 ring-emerald-700/60'
                          : 'bg-slate-800 text-slate-400'
                      }`}
                    >
                      <Radio className="h-3 w-3" />
                      {viewers} watching
                    </span>
                  </div>

                  {currentSlot ? (
                    <div className="mt-3 space-y-2">
                      <div className="flex items-center gap-3">
                        {currentSlot.thumbnail_url ? (
                          <img
                            src={currentSlot.thumbnail_url}
                            alt=""
                            className="h-12 w-20 shrink-0 rounded object-cover bg-slate-800"
                          />
                        ) : (
                          <div className="flex h-12 w-20 shrink-0 items-center justify-center rounded bg-slate-800 text-slate-500">
                            <Tv className="h-5 w-5" />
                          </div>
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-sm font-medium text-slate-100">{currentSlot.title}</div>
                          <div className="text-xs text-slate-400">
                            {formatTime(currentSlot.start_time)} – {formatTime(currentSlot.end_time)} ·{' '}
                            <span className="uppercase">{currentSlot.item_type.replace('_', ' ')}</span>
                          </div>
                        </div>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                        <div className="h-full rounded-full bg-sky-500" style={{ width: `${pct}%` }} />
                      </div>
                      {nextSlot && (
                        <div className="truncate text-xs text-slate-400">
                          <span className="text-slate-500">Next ({formatTime(nextSlot.start_time)}):</span>{' '}
                          {nextSlot.title}
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="mt-3 rounded-lg bg-slate-950/60 px-3 py-2 text-xs text-slate-400">
                      Nothing scheduled. Poll feeds and click <strong>Rebuild EPG</strong>.
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
