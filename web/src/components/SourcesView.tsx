import { useEffect, useState } from 'react';
import { Upload, RefreshCw, Trash2, Plus, Search, Copy, Check, ExternalLink, Sparkles } from 'lucide-react';
import { api } from '../api';
import { copyToClipboard } from '../utils/clipboard';
import type { YoutubeChannelSearchResult, YoutubeSource } from '../types';

const QUICK_GRAB_SNIPPET = `(async()=>{let n=0,s=0;while(s<3){window.scrollTo(0,document.documentElement.scrollHeight);await new Promise(r=>setTimeout(r,1000));const c=document.querySelectorAll('ytd-channel-renderer').length;s=c===n?s+1:0;n=c;}const map=new Map();document.querySelectorAll('ytd-channel-renderer').forEach(el=>{const d=el.data||el.__data?.data;const id=d?.channelId;const name=d?.title?.simpleText||el.querySelector('#text')?.textContent?.trim();const href=el.querySelector('a#main-link')?.getAttribute('href');if(id&&/^UC[\\w-]{20,}$/.test(id))map.set(id,{ytChannelId:id,name:name||id});else if(href)map.set(href,{url:'https://www.youtube.com'+href,name:name||href});});const json=JSON.stringify([...map.values()],null,2);try{copy(json)}catch{}try{await navigator.clipboard.writeText(json)}catch{}const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([json],{type:'application/json'}));a.download='flowtube-subscriptions.json';a.click();console.log('FlowTube exported '+map.size+' subscriptions!');})();`;

type ImportTab = 'search' | 'quickgrab' | 'urls' | 'csv';

export function SourcesView() {
  const [sources, setSources] = useState<YoutubeSource[]>([]);
  const [tab, setTab] = useState<ImportTab>('search');
  const [content, setContent] = useState('');
  const [busy, setBusy] = useState(false);
  const [pruning, setPruning] = useState(false);
  const [pollingId, setPollingId] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [copiedScript, setCopiedScript] = useState(false);

  // Built-in YouTube Channel Search state
  const [searchQuery, setSearchQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchResults, setSearchResults] = useState<YoutubeChannelSearchResult[]>([]);
  const [addingId, setAddingId] = useState<string | null>(null);

  const load = async () => {
    setSources(await api.getSources());
  };

  useEffect(() => {
    void load();
  }, []);

  const existingIds = new Set(sources.map((s) => s.yt_channel_id));

  const handleSearch = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!searchQuery.trim()) return;
    setSearching(true);
    setNotice(null);
    try {
      const results = await api.searchSources(searchQuery.trim());
      setSearchResults(results);
      if (results.length === 0) {
        setNotice(`No YouTube channels found for "${searchQuery.trim()}".`);
      }
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Search failed');
    } finally {
      setSearching(false);
    }
  };

  const handleQuickAdd = async (ch: YoutubeChannelSearchResult) => {
    setAddingId(ch.ytChannelId);
    try {
      await api.addSource(ch.ytChannelId, ch.name);
      await load();
      setNotice(`Added "${ch.name}". Click Poll Feeds on the Status page (or the refresh icon below) to fetch videos.`);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Failed to add channel');
    } finally {
      setAddingId(null);
    }
  };

  const handleCopyScript = async () => {
    const ok = await copyToClipboard(QUICK_GRAB_SNIPPET);
    if (ok) {
      setCopiedScript(true);
      setTimeout(() => setCopiedScript(false), 2000);
    } else {
      setNotice('Could not copy automatically — select the script box below and press Ctrl+C / Cmd+C.');
    }
  };

  const handleFileUpload = async (file: File | undefined) => {
    if (!file) return;
    const text = await file.text();
    setContent(text);
    if (file.name.toLowerCase().endsWith('.json')) {
      setTab('quickgrab');
    } else if (file.name.toLowerCase().endsWith('.csv')) {
      setTab('csv');
    }
  };

  const handleImport = async () => {
    if (!content.trim() || tab === 'search') return;
    setBusy(true);
    setNotice(null);
    const mode = tab === 'quickgrab' ? 'json' : tab;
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

  const handlePruneShorts = async () => {
    setPruning(true);
    setNotice(null);
    try {
      const res = await api.pruneShorts(true);
      setNotice(
        res.pruned > 0
          ? `Pruned ${res.pruned} legacy Short(s) across ${res.affectedSources} subscription(s) and refreshed EPG (${res.schedule.slotsCreated} slots).`
          : `Scanned ${res.scanned} short candidate(s) — no legacy Shorts found!`,
      );
      await load();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Failed to prune Shorts');
    } finally {
      setPruning(false);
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
          Search channels by name, bulk-grab your subscriptions in 10 seconds, or paste any YouTube video/channel URL. Polled via free RSS feeds.
        </p>
      </div>

      {notice && (
        <div className="rounded-lg border border-sky-800/60 bg-sky-950/40 px-4 py-2.5 text-sm text-sky-200">
          {notice}
        </div>
      )}

      {/* Import & Search Card */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap gap-1 rounded-lg bg-slate-950 p-1">
            {(
              [
                { id: 'search', label: 'Search Channels' },
                { id: 'quickgrab', label: 'Quick-Grab (10s Bulk)' },
                { id: 'urls', label: 'Smart URL Paste' },
                { id: 'csv', label: 'Takeout CSV' },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                onClick={() => setTab(t.id)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition ${
                  tab === t.id ? 'bg-slate-800 text-slate-100' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>

          {(tab === 'quickgrab' || tab === 'csv') && (
            <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700">
              <Upload className="h-3.5 w-3.5" />
              Upload {tab === 'quickgrab' ? 'JSON' : 'CSV'}
              <input
                type="file"
                accept=".json,.csv,.txt"
                className="hidden"
                onChange={(e) => void handleFileUpload(e.target.files?.[0])}
              />
            </label>
          )}
        </div>

        {/* Tab 1: Built-in YouTube Channel Search */}
        {tab === 'search' && (
          <div className="space-y-3">
            <form onSubmit={(e) => void handleSearch(e)} className="flex gap-2">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search YouTube channels by name (e.g. Veritasium, MKBHD, 3Blue1Brown)…"
                  className="w-full rounded-lg border border-slate-800 bg-slate-950 py-2 pl-9 pr-3 text-sm text-slate-100 placeholder-slate-500 focus:border-sky-600 focus:outline-none"
                />
              </div>
              <button
                type="submit"
                disabled={searching || !searchQuery.trim()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-4 py-2 text-sm font-medium text-white hover:bg-sky-500 disabled:opacity-50"
              >
                <Search className="h-4 w-4" />
                {searching ? 'Searching…' : 'Search'}
              </button>
            </form>

            {searchResults.length > 0 && (
              <div className="grid gap-2 sm:grid-cols-2">
                {searchResults.map((ch) => {
                  const alreadyAdded = existingIds.has(ch.ytChannelId);
                  return (
                    <div
                      key={ch.ytChannelId}
                      className="flex items-center justify-between gap-3 rounded-lg border border-slate-800 bg-slate-950/70 p-2.5"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        {ch.thumbnailUrl ? (
                          <img
                            src={ch.thumbnailUrl}
                            alt=""
                            className="h-10 w-10 shrink-0 rounded-full object-cover bg-slate-800"
                          />
                        ) : (
                          <div className="h-10 w-10 shrink-0 rounded-full bg-slate-800" />
                        )}
                        <div className="min-w-0">
                          <div className="truncate text-sm font-medium text-slate-100">{ch.name}</div>
                          <div className="truncate text-xs text-slate-400">
                            {[ch.handle, ch.subscribers].filter(Boolean).join(' · ') || ch.ytChannelId}
                          </div>
                        </div>
                      </div>
                      <button
                        onClick={() => void handleQuickAdd(ch)}
                        disabled={alreadyAdded || addingId === ch.ytChannelId}
                        className={`shrink-0 inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                          alreadyAdded
                            ? 'bg-emerald-950/70 text-emerald-300 ring-1 ring-emerald-800/60'
                            : 'bg-sky-600 text-white hover:bg-sky-500 disabled:opacity-50'
                        }`}
                      >
                        {alreadyAdded ? (
                          <>
                            <Check className="h-3.5 w-3.5" />
                            Added
                          </>
                        ) : (
                          <>
                            <Plus className="h-3.5 w-3.5" />
                            {addingId === ch.ytChannelId ? 'Adding…' : 'Add'}
                          </>
                        )}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Tab 2: Quick-Grab 10-Second Bulk Export */}
        {tab === 'quickgrab' && (
          <div className="space-y-3">
            <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-3.5 space-y-2.5 text-xs text-slate-300">
              <div className="flex items-center gap-1.5 font-medium text-slate-100">
                <Sparkles className="h-4 w-4 text-sky-400" />
                Export all your YouTube subscriptions in ~10 seconds (no Takeout, no cookies sent to FlowTube)
              </div>
              <ol className="list-decimal space-y-1.5 pl-4 text-slate-400">
                <li>
                  Open your{' '}
                  <a
                    href="https://www.youtube.com/feed/channels"
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-sky-400 hover:underline"
                  >
                    YouTube Subscriptions page
                    <ExternalLink className="h-3 w-3" />
                  </a>{' '}
                  in your browser.
                </li>
                <li>
                  Open DevTools Console (<kbd className="rounded bg-slate-800 px-1 py-0.5 text-[11px]">F12</kbd> →{' '}
                  <strong>Console</strong>), paste the script below, and press <strong>Enter</strong>. It scrolls to load all channels, copies the JSON, and downloads{' '}
                  <code className="text-slate-200">flowtube-subscriptions.json</code>.
                </li>
                <li>Paste the JSON below (or click <strong>Upload JSON</strong> above) and hit <strong>Import</strong>.</li>
              </ol>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => void handleCopyScript()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-100 hover:bg-slate-700"
                >
                  {copiedScript ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
                  {copiedScript ? 'Copied Quick-Grab Script!' : 'Copy Quick-Grab Script'}
                </button>
                <input
                  type="text"
                  readOnly
                  value={QUICK_GRAB_SNIPPET}
                  onFocus={(e) => e.currentTarget.select()}
                  aria-label="Quick-Grab script"
                  className="min-w-[200px] flex-1 rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-1.5 font-mono text-[11px] text-slate-400 focus:border-sky-600 focus:text-slate-200 focus:outline-none"
                />
              </div>
            </div>

            <textarea
              value={content}
              onChange={(e) => setContent(e.target.value)}
              rows={4}
              placeholder='Paste the copied JSON array here (e.g. [{"ytChannelId":"UC...","name":"..."}]) or upload flowtube-subscriptions.json above…'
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
        )}

        {/* Tab 3 & 4: Smart URL Paste or Takeout CSV */}
        {(tab === 'urls' || tab === 'csv') && (
          <div className="space-y-3">
            <textarea
              value={content}
              onChange={(e) => setContent(e.target.value)}
              rows={4}
              placeholder={
                tab === 'urls'
                  ? 'One per line — paste ANY YouTube video URL, Shorts URL, @handle, channel URL, or UC ID:\nhttps://www.youtube.com/watch?v=dQw4w9WgXcQ\nhttps://www.youtube.com/@mkbhd\nUCBJycsmduvYEL83R_U4JriQ'
                  : 'Paste Google Takeout subscriptions.csv contents or upload the file above…'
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
        )}
      </div>

      {/* Sources List */}
      <div className="overflow-hidden rounded-xl border border-slate-800 bg-slate-900/70">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-slate-950/40 px-4 py-2.5">
          <div className="text-xs font-medium text-slate-300">
            {sources.length} Subscription{sources.length === 1 ? '' : 's'}
          </div>
          <button
            type="button"
            disabled={pruning || sources.length === 0}
            onClick={() => void handlePruneShorts()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
          >
            <Trash2 className="h-3.5 w-3.5 text-amber-400" />
            {pruning ? 'Pruning Shorts…' : 'Prune Legacy Shorts'}
          </button>
        </div>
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
                    <div className="flex items-center gap-2 font-medium text-slate-100">
                      <span>{s.name}</span>
                      {s.source_type === 'playlist' && (
                        <span className="rounded-full bg-violet-950/80 px-2 py-0.5 text-[10px] font-semibold text-violet-300 ring-1 ring-violet-700/60">
                          Playlist
                        </span>
                      )}
                      {s.poll_priority === 'hourly' && (
                        <span className="rounded-full bg-cyan-950/80 px-2 py-0.5 text-[10px] font-semibold text-cyan-300 ring-1 ring-cyan-700/60">
                          Hourly
                        </span>
                      )}
                    </div>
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
