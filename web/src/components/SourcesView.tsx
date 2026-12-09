import { useEffect, useState } from 'react';
import { Upload, RefreshCw, Trash2, Plus } from 'lucide-react';
import { api } from '../api';
import type { YoutubeSource } from '../types';

export function SourcesView() {
  const [sources, setSources] = useState<YoutubeSource[]>([]);
  const [mode, setMode] = useState<'urls' | 'csv' | 'opml'>('urls');
  const [content, setContent] = useState('');
  const [busy, setBusy] = useState(false);
  const [pollingId, setPollingId] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = async () => {
    setSources(await api.getSources());
  };

  useEffect(() => {
    void load();
  }, []);

  const handleFileUpload = async (file: File | undefined) => {
    if (!file) return;
    const text = await file.text();
    setContent(text);
    if (file.name.toLowerCase().endsWith('.opml') || file.name.toLowerCase().endsWith('.xml')) {
      setMode('opml');
    } else if (file.name.toLowerCase().endsWith('.csv')) {
      setMode('csv');
    }
  };

  const handleImport = async () => {
    if (!content.trim()) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.importSources(mode, content);
      setNotice(
        `Imported ${res.added} new channel(s) (${res.total} parsed).` +
          (res.failed.length ? ` Could not resolve: ${res.failed.join(', ')}` : ''),
      );
      setContent('');
      await load();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Import failed');
    } finally {
      setBusy(false);
    }
  };

  const handlePollOne = async (id: number) => {
    setPollingId(id);
    try {
      const res = await api.pollSource(id);
      setNotice(`Polled feed: ${res.fetched} item(s) checked, ${res.added} new video(s) added.`);
      await load();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Poll failed');
    } finally {
      setPollingId(null);
    }
  };

  const handleToggle = async (s: YoutubeSource) => {
    await api.updateSource(s.id, { enabled: !s.enabled });
    await load();
  };

  const handleDelete = async (id: number) => {
    await api.deleteSource(id);
    await load();
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold text-slate-100">YouTube Subscriptions</h2>
        <p className="text-sm text-slate-400">
          Import channels via Google Takeout CSV, OPML, or paste URLs / @handles / UC channel IDs. Polled via free RSS feeds.
        </p>
      </div>

      {notice && (
        <div className="rounded-lg border border-sky-800/60 bg-sky-950/40 px-4 py-2.5 text-sm text-sky-200">
          {notice}
        </div>
      )}

      {/* Import Box */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex gap-1 rounded-lg bg-slate-950 p-1">
            {(
              [
                { id: 'urls', label: 'URLs / @handles / IDs' },
                { id: 'csv', label: 'Google Takeout CSV' },
                { id: 'opml', label: 'OPML Export' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                onClick={() => setMode(tab.id)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition ${
                  mode === tab.id ? 'bg-slate-800 text-slate-100' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700">
            <Upload className="h-3.5 w-3.5" />
            Upload CSV / OPML
            <input
              type="file"
              accept=".csv,.opml,.xml,.txt"
              className="hidden"
              onChange={(e) => void handleFileUpload(e.target.files?.[0])}
            />
          </label>
        </div>

        <textarea
          value={content}
          onChange={(e) => setContent(e.target.value)}
          rows={4}
          placeholder={
            mode === 'urls'
              ? 'One per line:\nhttps://www.youtube.com/@mkbhd\nUCBJycsmduvYEL83R_U4JriQ'
              : mode === 'csv'
                ? 'Paste Google Takeout subscriptions.csv contents or upload the file above…'
                : 'Paste YouTube OPML XML contents or upload the file above…'
          }
          className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-200 placeholder-slate-500 focus:border-sky-600 focus:outline-none"
        />

        <div className="flex justify-end">
          <button
            onClick={handleImport}
            disabled={busy || !content.trim()}
            className="inline-flex items-center gap-2 rounded-lg bg-sky-600 px-4 py-2 text-sm font-medium text-white hover:bg-sky-500 disabled:opacity-50"
          >
            <Plus className="h-4 w-4" />
            {busy ? 'Importing…' : 'Import Subscriptions'}
          </button>
        </div>
      </div>

      {/* Sources List */}
      <div className="overflow-hidden rounded-xl border border-slate-800 bg-slate-900/70">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-slate-800 bg-slate-950/60 text-xs uppercase text-slate-400">
            <tr>
              <th className="px-4 py-3">Channel</th>
              <th className="px-4 py-3">Videos</th>
              <th className="px-4 py-3">Last Polled</th>
              <th className="px-4 py-3 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/80">
            {sources.length === 0 ? (
              <tr>
                <td colSpan={4} className="px-4 py-8 text-center text-slate-400">
                  No subscriptions imported yet.
                </td>
              </tr>
            ) : (
              sources.map((s) => (
                <tr key={s.id} className={s.enabled ? '' : 'opacity-50'}>
                  <td className="px-4 py-3">
                    <div className="font-medium text-slate-100">{s.name}</div>
                    <div className="font-mono text-xs text-slate-500">{s.yt_channel_id}</div>
                  </td>
                  <td className="px-4 py-3 text-xs text-slate-300">
                    {s.video_count ?? 0} total
                    {(s.graveyard_count ?? 0) > 0 && (
                      <span className="ml-2 text-amber-400">{s.graveyard_count} graveyard</span>
                    )}
                    {(s.blocked_count ?? 0) > 0 && (
                      <span className="ml-2 text-rose-400">{s.blocked_count} blocked</span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-xs text-slate-400">
                    {s.last_polled_at ? new Date(s.last_polled_at + 'Z').toLocaleString() : 'Never'}
                  </td>
                  <td className="px-4 py-3 text-right">
                    <div className="inline-flex items-center gap-1.5">
                      <button
                        onClick={() => void handleToggle(s)}
                        className="rounded border border-slate-700 px-2 py-1 text-xs text-slate-300 hover:bg-slate-800"
                      >
                        {s.enabled ? 'Disable' : 'Enable'}
                      </button>
                      <button
                        onClick={() => void handlePollOne(s.id)}
                        disabled={pollingId === s.id}
                        className="rounded border border-slate-700 p-1.5 text-slate-300 hover:bg-slate-800"
                        title="Poll RSS now"
                      >
                        <RefreshCw className={`h-3.5 w-3.5 ${pollingId === s.id ? 'animate-spin' : ''}`} />
                      </button>
                      <button
                        onClick={() => void handleDelete(s.id)}
                        className="rounded border border-slate-700 p-1.5 text-rose-400 hover:bg-rose-950/60"
                        title="Delete"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
