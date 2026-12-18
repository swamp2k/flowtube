import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Plus, Trash2, Save, Clock, Film, Sparkles, Upload, RotateCcw, Filter, ChevronDown, ChevronRight } from 'lucide-react';
import { api } from '../api';
import { SETTING_HELP } from '../lib/settingHelp';
import { DirectorPanel } from './DirectorPanel';
import { HelpTip } from './HelpTip';
import type {
  ChannelMode,
  ChannelTempo,
  PostPrimeSource,
  ScoutRecency,
  TvChannel,
  YoutubeSource,
} from '../types';

export function ChannelsView() {
  const [channels, setChannels] = useState<TvChannel[]>([]);
  const [sources, setSources] = useState<YoutubeSource[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [search, setSearch] = useState('');
  const [notice, setNotice] = useState<string | null>(null);

  // New channel form
  const [newNumber, setNewNumber] = useState('101');
  const [newName, setNewName] = useState('');
  const [newMode, setNewMode] = useState<ChannelMode>('youtube');

  // Daypart add form
  const [dpName, setDpName] = useState('Morning');
  const [dpStart, setDpStart] = useState('06:00');
  const [dpEnd, setDpEnd] = useState('12:00');
  const [dpMinMin, setDpMinMin] = useState('0');
  const [dpMaxMin, setDpMaxMin] = useState('15');
  const [dpMinRatio, setDpMinRatio] = useState('0');

  // Jellyfin & Plex pickers
  const [jfLibs, setJfLibs] = useState<Array<{ id: string; name: string }>>([]);
  const [jfGenres, setJfGenres] = useState<string[]>([]);
  const [jfPlaylists, setJfPlaylists] = useState<Array<{ id: string; name: string }>>([]);
  const [plexLibs, setPlexLibs] = useState<Array<{ id: string; name: string }>>([]);
  const [plexGenres, setPlexGenres] = useState<string[]>([]);
  const [plexPlaylists, setPlexPlaylists] = useState<Array<{ id: string; name: string }>>([]);

  const load = async () => {
    const [chList, srcList] = await Promise.all([api.getChannels(), api.getSources()]);
    setChannels(chList);
    setSources(srcList);
    if (chList.length > 0 && (selectedId === null || !chList.some((c) => c.id === selectedId))) {
      setSelectedId(chList[0].id);
    }
    if (chList.length > 0) {
      const maxNum = Math.max(...chList.map((c) => c.channel_number));
      setNewNumber(String(maxNum + 1));
    }
  };

  useEffect(() => {
    void load();
    void Promise.all([
      api.getJellyfinLibraries().then(setJfLibs).catch(() => {}),
      api.getJellyfinGenres().then(setJfGenres).catch(() => {}),
      api.getJellyfinPlaylists().then(setJfPlaylists).catch(() => {}),
      api.getPlexLibraries().then(setPlexLibs).catch(() => {}),
      api.getPlexGenres().then(setPlexGenres).catch(() => {}),
      api.getPlexPlaylists().then(setPlexPlaylists).catch(() => {}),
    ]);
  }, []);

  const selected = channels.find((c) => c.id === selectedId) ?? null;

  const handleCreate = async () => {
    if (!newName.trim()) return;
    setNotice(null);
    try {
      const created = await api.createChannel({
        channel_number: Number(newNumber),
        name: newName.trim(),
        channel_mode: newMode,
      });
      setNewName('');
      await load();
      setSelectedId(created.id);
      setNotice(`Created channel ${created.channel_number} — ${created.name}.`);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Failed to create channel');
    }
  };

  const handleSaveChannel = async (ch: TvChannel, patch: Record<string, unknown>) => {
    setNotice(null);
    try {
      await api.updateChannel(ch.id, patch);
      await load();
      setNotice(`Saved "${ch.name}". Click "Rebuild EPG" in Status to apply to the guide.`);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Save failed');
    }
  };

  const handleDeleteChannel = async (id: number) => {
    await api.deleteChannel(id);
    setSelectedId(null);
    await load();
  };

  const handleAddDaypart = async () => {
    if (!selected || !dpName.trim()) return;
    await api.addDaypart(selected.id, {
      name: dpName.trim(),
      start_time: dpStart,
      end_time: dpEnd,
      min_duration_sec: Number(dpMinMin || 0) * 60,
      max_duration_sec: Number(dpMaxMin || 0) * 60,
      min_vote_ratio: Number(dpMinRatio || 0),
    });
    await load();
  };

  const handleDeleteDaypart = async (dpId: number) => {
    await api.deleteDaypart(dpId);
    await load();
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold text-slate-100">TV Channels & Dayparts</h2>
        <p className="text-sm text-slate-400">
          Create themed networks, assign YouTube subscriptions, configure daypart duration rules, and set post-prime-time movies.
        </p>
      </div>

      {notice && (
        <div className="rounded-lg border border-sky-800/60 bg-sky-950/40 px-4 py-2.5 text-sm text-sky-200">
          {notice}
        </div>
      )}

      {/* AI TV Director (Draft & Review — never auto-publishes) */}
      <DirectorPanel
        sources={sources}
        onApplied={async (msg) => {
          setNotice(msg);
          await load();
        }}
      />

      {/* Create new channel bar */}
      <div className="flex flex-wrap items-end gap-3 rounded-xl border border-slate-800 bg-slate-900/70 p-4">
        <div>
          <label className="block text-xs text-slate-400">Ch #</label>
          <input
            type="number"
            value={newNumber}
            onChange={(e) => setNewNumber(e.target.value)}
            className="mt-1 w-24 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100"
          />
        </div>
        <div className="flex-1 min-w-[200px]">
          <label className="block text-xs text-slate-400">Channel Name</label>
          <input
            type="text"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="e.g. Tech & Reviews, 24/7 Sci-Fi Movies, NASA Live"
            className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100 placeholder-slate-500"
          />
        </div>
        <div>
          <label className="block text-xs text-slate-400">Mode</label>
          <select
            value={newMode}
            onChange={(e) => setNewMode(e.target.value as ChannelMode)}
            className="mt-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100"
          >
            <option value="youtube">YouTube VOD</option>
            <option value="plex_247">24/7 Plex</option>
            <option value="jellyfin_247">24/7 Jellyfin</option>
            <option value="youtube_live">24/7 YouTube Live</option>
          </select>
        </div>
        <button
          onClick={handleCreate}
          disabled={!newName.trim()}
          className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-sky-500 disabled:opacity-50"
        >
          <Plus className="h-4 w-4" />
          Add Channel
        </button>
      </div>

      <div className="grid gap-6 lg:grid-cols-12 items-start">
        {/* Print TV Guide Lineup Directory */}
        <div className="lg:col-span-5">
          <div className="overflow-hidden rounded-lg border border-zinc-300 bg-white">
            <div className="flex items-center justify-between gap-2 border-b-2 border-[#18181b] bg-[#faf9f6] px-3.5 py-2.5">
              <span className="text-xs font-extrabold uppercase tracking-wider text-[#18181b]">
                Channel Lineup ({channels.length})
              </span>
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Filter channels…"
                className="w-40 rounded border border-zinc-300 bg-white px-2 py-1 text-xs text-zinc-900 placeholder-zinc-400"
              />
            </div>

            {channels.length === 0 ? (
              <div className="p-6 text-center text-sm text-zinc-500">
                No channels created yet.
              </div>
            ) : (
              <div className="max-h-[72vh] overflow-y-auto divide-y divide-zinc-200">
                {channels
                  .filter((ch) => {
                    const q = search.trim().toLowerCase();
                    if (!q) return true;
                    return (
                      ch.name.toLowerCase().includes(q) ||
                      String(ch.channel_number).includes(q)
                    );
                  })
                  .map((ch) => {
                    const isSelected = selectedId === ch.id;
                    return (
                      <button
                        key={ch.id}
                        onClick={() => setSelectedId(ch.id)}
                        className={`flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left transition ${
                          isSelected
                            ? 'bg-blue-50/90'
                            : 'bg-white hover:bg-zinc-50'
                        }`}
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <span
                            className={`inline-block w-10 shrink-0 rounded py-0.5 text-center font-mono text-xs font-extrabold tabular-nums text-white ${
                              isSelected ? 'bg-[#1d4ed8]' : 'bg-[#18181b]'
                            }`}
                          >
                            {ch.channel_number}
                          </span>
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 truncate text-sm font-bold text-[#18181b]">
                              <span className="truncate">{ch.name}</span>
                              {!ch.enabled && (
                                <span className="shrink-0 rounded bg-zinc-200 px-1.5 py-0.5 text-[10px] font-semibold text-zinc-600">
                                  Off
                                </span>
                              )}
                            </div>
                            <div className="text-[11px] text-zinc-500">
                              {ch.channel_mode === 'plex_247'
                                ? '24/7 Plex'
                                : ch.channel_mode === 'jellyfin_247'
                                  ? '24/7 Jellyfin'
                                  : ch.channel_mode === 'youtube_live'
                                    ? '24/7 Live'
                                    : `${ch.sourceIds.length} source${ch.sourceIds.length === 1 ? '' : 's'}`}
                              {ch.max_video_age_hours ? ` · Max ${ch.max_video_age_hours}h` : ''}
                            </div>
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          {ch.channel_tempo === 'news_desk' && (
                            <span className="rounded-full bg-red-100 px-2 py-0.5 text-[10px] font-bold text-red-800">
                              News Desk
                            </span>
                          )}
                          {ch.overnight_scout_enabled === 1 && (
                            <span
                              className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                                ch.overnight_scout_auto_apply
                                  ? 'bg-emerald-100 text-emerald-800'
                                  : 'bg-zinc-100 text-zinc-700'
                              }`}
                            >
                              {ch.overnight_scout_auto_apply ? 'Auto-Pilot' : 'Scout'}
                            </span>
                          )}
                        </div>
                      </button>
                    );
                  })}
              </div>
            )}
          </div>
        </div>

        {/* Selected channel editorial sheet */}
        <div className="lg:col-span-7">
          {selected ? (
            <ChannelEditor
              key={selected.id}
              channel={selected}
              sources={sources}
              jfLibs={jfLibs}
              jfGenres={jfGenres}
              jfPlaylists={jfPlaylists}
              plexLibs={plexLibs}
              plexGenres={plexGenres}
              plexPlaylists={plexPlaylists}
              onSave={(patch) => handleSaveChannel(selected, patch)}
              onDelete={() => handleDeleteChannel(selected.id)}
              dpState={{
                dpName,
                setDpName,
                dpStart,
                setDpStart,
                dpEnd,
                setDpEnd,
                dpMinMin,
                setDpMinMin,
                dpMaxMin,
                setDpMaxMin,
                dpMinRatio,
                setDpMinRatio,
                onAdd: handleAddDaypart,
                onDelete: handleDeleteDaypart,
              }}
            />
          ) : (
            <div className="rounded-xl border border-dashed border-slate-800 p-10 text-center text-sm text-slate-400">
              Select a channel on the left to configure its subscriptions, dayparts, and post-prime-time programming.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function ChannelEditor(props: {
  channel: TvChannel;
  sources: YoutubeSource[];
  jfLibs: Array<{ id: string; name: string }>;
  jfGenres: string[];
  jfPlaylists: Array<{ id: string; name: string }>;
  plexLibs: Array<{ id: string; name: string }>;
  plexGenres: string[];
  plexPlaylists: Array<{ id: string; name: string }>;
  onSave: (patch: Record<string, unknown>) => Promise<void>;
  onDelete: () => Promise<void>;
  dpState: {
    dpName: string;
    setDpName: (v: string) => void;
    dpStart: string;
    setDpStart: (v: string) => void;
    dpEnd: string;
    setDpEnd: (v: string) => void;
    dpMinMin: string;
    setDpMinMin: (v: string) => void;
    dpMaxMin: string;
    setDpMaxMin: (v: string) => void;
    dpMinRatio: string;
    setDpMinRatio: (v: string) => void;
    onAdd: () => Promise<void>;
    onDelete: (id: number) => Promise<void>;
  };
}) {
  const { channel, sources, jfLibs, jfGenres, jfPlaylists, plexLibs, plexGenres, plexPlaylists, onSave, onDelete, dpState } = props;
  const parsedCfg = (() => {
    try {
      return JSON.parse(channel.post_prime_config || '{}') as Record<string, string>;
    } catch {
      return {};
    }
  })();
  const parsedModeCfg = (() => {
    try {
      return JSON.parse(channel.channel_mode_config || '{}') as Record<string, string>;
    } catch {
      return {};
    }
  })();

  const [name, setName] = useState(channel.name);
  const [channelNumber, setChannelNumber] = useState(String(channel.channel_number));
  const [channelMode, setChannelMode] = useState<ChannelMode>(channel.channel_mode ?? 'youtube');
  const [modeLibraryId, setModeLibraryId] = useState(parsedModeCfg.library_id ?? '');
  const [modeGenre, setModeGenre] = useState(parsedModeCfg.genre ?? '');
  const [modePlaylistId, setModePlaylistId] = useState(parsedModeCfg.playlist_id ?? '');
  const [modeMediaType, setModeMediaType] = useState<'movie' | 'episode'>(
    parsedModeCfg.media_type === 'episode' ? 'episode' : 'movie',
  );
  const [liveUrl, setLiveUrl] = useState(parsedModeCfg.live_url ?? parsedModeCfg.video_id ?? '');
  const [liveLabel, setLiveLabel] = useState(parsedModeCfg.label ?? '');
  const [liveDesc, setLiveDesc] = useState(parsedModeCfg.description ?? '');
  const [logoUrl, setLogoUrl] = useState(channel.logo_url ?? '');
  const [logoBusy, setLogoBusy] = useState(false);
  const [logoError, setLogoError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [enabled, setEnabled] = useState(Boolean(channel.enabled));
  const [rewriteTitles, setRewriteTitles] = useState(Boolean(channel.rewrite_titles));
  const [loopPool, setLoopPool] = useState(channel.loop_pool !== 0);
  const [repeatCooldownHours, setRepeatCooldownHours] = useState(String(channel.repeat_cooldown_hours ?? 24));
  const [broadcastStart, setBroadcastStart] = useState(channel.broadcast_start_hour ?? '');
  const [broadcastEnd, setBroadcastEnd] = useState(channel.broadcast_end_hour ?? '');
  const [showBible, setShowBible] = useState(channel.show_bible ?? '');
  const [channelTempo, setChannelTempo] = useState<ChannelTempo>(
    channel.channel_tempo === 'news_desk' ? 'news_desk' : 'evergreen',
  );
  const [maxVideoAgeHours, setMaxVideoAgeHours] = useState(
    channel.max_video_age_hours !== null && channel.max_video_age_hours !== undefined
      ? String(channel.max_video_age_hours)
      : '',
  );
  const [expiresAtLocal, setExpiresAtLocal] = useState(() => {
    if (!channel.expires_at) return '';
    const d = new Date(channel.expires_at);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  });
  const [scoutTopic, setScoutTopic] = useState(channel.scout_topic ?? '');
  const [overnightScout, setOvernightScout] = useState(Boolean(channel.overnight_scout_enabled));
  const [overnightAutoApply, setOvernightAutoApply] = useState(
    Boolean(channel.overnight_scout_auto_apply),
  );
  const [scoutRecency, setScoutRecency] = useState<ScoutRecency>(
    channel.scout_recency ?? 'auto',
  );
  const [filterBusy, setFilterBusy] = useState(false);
  const [filterNote, setFilterNote] = useState<string | null>(null);
  const [sourceIds, setSourceIds] = useState<number[]>(channel.sourceIds);
  const [postPrimeSource, setPostPrimeSource] = useState<PostPrimeSource>(channel.post_prime_source);
  const [postPrimeStart, setPostPrimeStart] = useState(channel.post_prime_start || '22:30');
  const [allowOverrun, setAllowOverrun] = useState(Boolean(channel.allow_movie_overrun));
  const [libraryId, setLibraryId] = useState(parsedCfg.library_id ?? '');
  const [genre, setGenre] = useState(parsedCfg.genre ?? '');
  const [playlistId, setPlaylistId] = useState(parsedCfg.playlist_id ?? '');

  const toggleSource = (id: number) => {
    setSourceIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const handleLogoUpload = async (file: File | undefined) => {
    if (!file) return;
    setLogoBusy(true);
    setLogoError(null);
    try {
      const res = await api.uploadChannelLogo(channel.id, file);
      setLogoUrl(res.logo_url);
    } catch (err) {
      let msg = err instanceof Error ? err.message : 'Logo upload failed';
      try {
        const parsed = JSON.parse(msg) as { error?: string };
        if (parsed.error) msg = parsed.error;
      } catch {
        // plain string
      }
      setLogoError(msg);
    } finally {
      setLogoBusy(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleResetLogo = async () => {
    setLogoBusy(true);
    setLogoError(null);
    try {
      await api.deleteChannelLogo(channel.id);
      setLogoUrl('');
    } catch (err) {
      setLogoError(err instanceof Error ? err.message : 'Reset failed');
    } finally {
      setLogoBusy(false);
    }
  };

  const previewLogoSrc = logoUrl.trim() || `/art/channel/${channel.id}.png`;

  const buildPatch = () => {
    const post_prime_config =
      postPrimeSource === 'library_genre' || postPrimeSource === 'plex_library_genre'
        ? { library_id: libraryId, genre }
        : postPrimeSource === 'playlist' || postPrimeSource === 'plex_playlist'
          ? { playlist_id: playlistId }
          : {};
    const channel_mode_config =
      channelMode === 'plex_247' || channelMode === 'jellyfin_247'
        ? modePlaylistId
          ? { playlist_id: modePlaylistId }
          : { library_id: modeLibraryId, genre: modeGenre, media_type: modeMediaType }
        : channelMode === 'youtube_live'
          ? { live_url: liveUrl.trim(), label: liveLabel.trim(), description: liveDesc.trim() }
          : {};
    const parsedMaxAge = Number(maxVideoAgeHours);
    return {
      name,
      channel_number: Number(channelNumber),
      logo_url: logoUrl || null,
      channel_mode: channelMode,
      channel_mode_config,
      enabled,
      rewrite_titles: rewriteTitles,
      loop_pool: loopPool,
      repeat_cooldown_hours: Math.max(0, Number(repeatCooldownHours || 0)),
      broadcast_start_hour: broadcastStart.trim() || null,
      broadcast_end_hour: broadcastEnd.trim() || null,
      show_bible: showBible.trim() || null,
      channel_tempo: channelTempo,
      max_video_age_hours:
        maxVideoAgeHours.trim() && Number.isFinite(parsedMaxAge) && parsedMaxAge > 0
          ? Math.round(parsedMaxAge)
          : null,
      expires_at: expiresAtLocal.trim() ? new Date(expiresAtLocal).toISOString() : null,
      scout_topic: scoutTopic.trim() || null,
      overnight_scout_enabled: overnightScout,
      overnight_scout_auto_apply: overnightScout ? overnightAutoApply : false,
      scout_recency: scoutRecency,
      sourceIds,
      post_prime_source: postPrimeSource,
      post_prime_start: postPrimeStart,
      post_prime_config,
      allow_movie_overrun: allowOverrun,
    };
  };

  const save = () => {
    void onSave(buildPatch());
  };

  const handleRerunFilter = async () => {
    if (!showBible.trim()) {
      setFilterNote('Enter a Show Bible rule above before running the filter.');
      return;
    }
    setFilterBusy(true);
    setFilterNote(null);
    try {
      await api.updateChannel(channel.id, buildPatch());
      const res = await api.evaluateChannelFilter(channel.id, true);
      setFilterNote(
        `Evaluated ${res.candidates} video(s): ${res.allowed} allowed, ${res.rejected} cut (${res.slotsCreated} EPG slots refreshed).`,
      );
    } catch (err) {
      let msg = err instanceof Error ? err.message : 'Show Bible evaluation failed';
      try {
        const parsed = JSON.parse(msg) as { error?: string };
        if (parsed.error) msg = parsed.error;
      } catch {
        // plain string
      }
      setFilterNote(msg);
    } finally {
      setFilterBusy(false);
    }
  };

  return (
    <div className="overflow-hidden rounded-lg border-2 border-[#18181b] bg-white shadow-sm">
      {/* Editorial Sheet Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 bg-[#faf9f6] px-5 py-4">
        <div className="flex flex-wrap items-center gap-2.5">
          <input
            type="number"
            value={channelNumber}
            onChange={(e) => setChannelNumber(e.target.value)}
            className="w-20 rounded-md border border-zinc-300 bg-white px-2.5 py-1.5 font-mono text-sm font-extrabold tabular-nums text-[#1d4ed8]"
          />
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-sm font-bold text-[#18181b]"
          />
          <label className="inline-flex items-center gap-1.5 text-xs font-medium text-zinc-700">
            <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
            On Air
          </label>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={save}
            className="inline-flex items-center gap-1.5 rounded-md bg-[#1d4ed8] px-4 py-1.5 text-xs font-bold text-white transition hover:bg-[#1e40af]"
          >
            <Save className="h-3.5 w-3.5" />
            Save changes
          </button>
          <button
            onClick={() => void onDelete()}
            className="rounded-md border border-red-200 bg-red-50 px-2.5 py-1.5 text-red-700 hover:bg-red-100"
            title="Delete channel"
          >
            <Trash2 className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div className="divide-y divide-zinc-200">
      {/* Show Bible, Freshness & Director (YouTube VOD mode — open by default) */}
      <SheetSection
        title="Channel Logo & Programming Mode"
        summary={
          channelMode === 'youtube'
            ? 'YouTube VOD Rotation'
            : channelMode === 'plex_247'
              ? '24/7 Plex'
              : channelMode === 'jellyfin_247'
                ? '24/7 Jellyfin'
                : '24/7 YouTube Live'
        }
        defaultOpen={channelMode !== 'youtube'}
      >
      <div className="space-y-4">
      <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/50 p-3.5">
        <label className="block text-xs font-medium text-slate-300">Channel Logo</label>
        <div className="flex flex-wrap items-center gap-3">
          <img
            src={previewLogoSrc}
            alt={`${name} logo preview`}
            className="h-14 w-24 shrink-0 rounded-lg border border-slate-700 bg-slate-900 object-contain p-1"
          />
          <div className="flex-1 min-w-[200px] space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml"
                className="hidden"
                onChange={(e) => void handleLogoUpload(e.target.files?.[0])}
              />
              <button
                type="button"
                disabled={logoBusy}
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
              >
                <Upload className="h-3.5 w-3.5" />
                {logoBusy ? 'Uploading…' : 'Upload Image'}
              </button>
              {logoUrl.trim() && (
                <button
                  type="button"
                  disabled={logoBusy}
                  onClick={() => void handleResetLogo()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 px-2.5 py-1.5 text-xs text-slate-400 hover:bg-slate-800 hover:text-slate-200 disabled:opacity-50"
                  title="Revert to auto-generated broadcast badge"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  Reset to Auto
                </button>
              )}
              <span className="text-[11px] text-slate-500">PNG, JPG, WebP, GIF, or SVG (max 2 MB)</span>
            </div>
            <input
              type="text"
              value={logoUrl}
              onChange={(e) => setLogoUrl(e.target.value)}
              placeholder="Or paste an external logo URL (leave blank for auto-generated badge)"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-200 placeholder-slate-500"
            />
          </div>
        </div>
        {logoError && <div className="text-xs text-rose-400">{logoError}</div>}
      </div>

      {/* Channel Mode Configuration */}
      <div className="space-y-3 rounded-lg border border-slate-800 bg-slate-950/50 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-xs font-medium uppercase tracking-wide text-slate-300">
            Channel Programming Mode
            <HelpTip label="Channel Programming Mode" text={SETTING_HELP.channel_mode} />
          </div>
          <select
            value={channelMode}
            onChange={(e) => setChannelMode(e.target.value as ChannelMode)}
            className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-1 text-xs font-medium text-sky-300"
          >
            <option value="youtube">YouTube VOD Rotation</option>
            <option value="plex_247">24/7 Plex Channel (Movies / TV Shows / Playlist)</option>
            <option value="jellyfin_247">24/7 Jellyfin Channel (Movies / TV Shows / Playlist)</option>
            <option value="youtube_live">24/7 YouTube Live / Slow TV Stream</option>
          </select>
        </div>

        {(channelMode === 'plex_247' || channelMode === 'jellyfin_247') && (() => {
          const isPlex = channelMode === 'plex_247';
          const libs = isPlex ? plexLibs : jfLibs;
          const genres = isPlex ? plexGenres : jfGenres;
          const playlists = isPlex ? plexPlaylists : jfPlaylists;
          const label = isPlex ? 'Plex' : 'Jellyfin';
          return (
            <div className="grid gap-3 sm:grid-cols-2 pt-1">
              <div>
                <label className="block text-xs text-slate-400">{label} Playlist (optional — overrides library)</label>
                <select
                  value={modePlaylistId}
                  onChange={(e) => setModePlaylistId(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-sm text-slate-100"
                >
                  <option value="">Use Library + Genre below</option>
                  {playlists.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>
              {!modePlaylistId && (
                <>
                  <div>
                    <label className="block text-xs text-slate-400">Media Type</label>
                    <select
                      value={modeMediaType}
                      onChange={(e) => setModeMediaType(e.target.value as 'movie' | 'episode')}
                      className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-sm text-slate-100"
                    >
                      <option value="movie">Movies</option>
                      <option value="episode">TV Show Episodes (24/7 Sitcoms / Series)</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs text-slate-400">{label} Library</label>
                    {libs.length > 0 ? (
                      <select
                        value={modeLibraryId}
                        onChange={(e) => setModeLibraryId(e.target.value)}
                        className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-sm text-slate-100"
                      >
                        <option value="">Auto-detect library</option>
                        {libs.map((l) => (
                          <option key={l.id} value={l.id}>
                            {l.name}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        type="text"
                        value={modeLibraryId}
                        onChange={(e) => setModeLibraryId(e.target.value)}
                        placeholder={`${label} library ID`}
                        className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-sm text-slate-100"
                      />
                    )}
                  </div>
                  <div>
                    <label className="block text-xs text-slate-400">Genre Filter (optional)</label>
                    {genres.length > 0 ? (
                      <select
                        value={modeGenre}
                        onChange={(e) => setModeGenre(e.target.value)}
                        className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-sm text-slate-100"
                      >
                        <option value="">All genres</option>
                        {genres.map((g) => (
                          <option key={g} value={g}>
                            {g}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        type="text"
                        value={modeGenre}
                        onChange={(e) => setModeGenre(e.target.value)}
                        placeholder="e.g. Sci-Fi, Comedy, Action"
                        className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-sm text-slate-100"
                      />
                    )}
                  </div>
                </>
              )}
            </div>
          );
        })()}

        {channelMode === 'youtube_live' && (
          <div className="grid gap-3 sm:grid-cols-2 pt-1">
            <div className="sm:col-span-2">
              <label className="block text-xs text-slate-400">YouTube Live URL or Video ID</label>
              <input
                type="text"
                value={liveUrl}
                onChange={(e) => setLiveUrl(e.target.value)}
                placeholder="https://www.youtube.com/watch?v=... or https://www.youtube.com/@SkyNews/live"
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-sm text-slate-100 placeholder-slate-500"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-400">EPG Guide Title (optional)</label>
              <input
                type="text"
                value={liveLabel}
                onChange={(e) => setLiveLabel(e.target.value)}
                placeholder="e.g. NASA Live Earth Views"
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-sm text-slate-100"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-400">Description (optional)</label>
              <input
                type="text"
                value={liveDesc}
                onChange={(e) => setLiveDesc(e.target.value)}
                placeholder="24/7 Live Broadcast"
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-sm text-slate-100"
              />
            </div>
          </div>
        )}
      </div>
      </div>
      </SheetSection>

      {/* Curation & Broadcast Rules */}
      <SheetSection
        title="EPG Titles & Broadcast Rules"
        summary={`Cooldown ${repeatCooldownHours || 0}h · ${loopPool ? 'Loop ON' : 'No Loop'}${broadcastStart && broadcastEnd ? ` · ${broadcastStart}–${broadcastEnd}` : ' · 24/7'}`}
        defaultOpen={false}
      >
      <div className="space-y-3">
        <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-slate-300">
          <Sparkles className="h-4 w-4 text-sky-400" />
          EPG Titles & Broadcast Rules
        </div>
        <div className="flex flex-col gap-2">
          <label className="inline-flex items-center gap-2 text-xs text-slate-200">
            <input
              type="checkbox"
              checked={rewriteTitles}
              onChange={(e) => setRewriteTitles(e.target.checked)}
            />
            <span>
              <strong>AI Clickbait Title Rewriter</strong> — rewrite sensational titles into calm TV-guide titles during ingest
              <HelpTip label="AI Clickbait Title Rewriter" text={SETTING_HELP.rewrite_titles} />
            </span>
          </label>
          <label className="inline-flex items-center gap-2 text-xs text-slate-300">
            <input
              type="checkbox"
              checked={loopPool}
              onChange={(e) => setLoopPool(e.target.checked)}
            />
            <span>
              Allow looping backlog when repeat cooldown is exhausted
              <HelpTip label="Loop Pool" text={SETTING_HELP.loop_pool} />
            </span>
          </label>
        </div>
        <div className="grid gap-3 sm:grid-cols-3 pt-1">
          <div>
            <label className="block text-xs text-slate-400">
              Repeat Cooldown (hours)
              <HelpTip label="Repeat Cooldown" text={SETTING_HELP.repeat_cooldown_hours} />
            </label>
            <input
              type="number"
              min={0}
              value={repeatCooldownHours}
              onChange={(e) => setRepeatCooldownHours(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-sm text-slate-100"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-400">
              Broadcast Start (optional)
              <HelpTip label="Broadcast Window" text={SETTING_HELP.broadcast_window} />
            </label>
            <input
              type="time"
              value={broadcastStart}
              onChange={(e) => setBroadcastStart(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-sm text-slate-100"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-400">
              Broadcast End (optional)
              <HelpTip label="Broadcast Window" text={SETTING_HELP.broadcast_window} />
            </label>
            <input
              type="time"
              value={broadcastEnd}
              onChange={(e) => setBroadcastEnd(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-sm text-slate-100"
            />
          </div>
        </div>
      </div>
      </SheetSection>

      {/* Show Bible, Tempo & Event Lifecycle (YouTube VOD mode only) */}
      {channelMode === 'youtube' && (
        <SheetSection
          title="Show Bible, Freshness & Director Scout"
          summary={`${channelTempo === 'news_desk' ? 'News Desk' : 'Evergreen'}${maxVideoAgeHours ? ` · Max ${maxVideoAgeHours}h` : ''}${overnightScout ? (overnightAutoApply ? ' · Auto-Pilot' : ' · Scout ON') : ''}`}
          defaultOpen={true}
        >
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-slate-300">
              <Filter className="h-4 w-4 text-emerald-400" />
              Show Bible & Channel Tempo
            </div>
            <button
              type="button"
              disabled={filterBusy || !showBible.trim()}
              onClick={() => void handleRerunFilter()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-700/70 bg-emerald-950/50 px-3 py-1 text-xs font-medium text-emerald-300 hover:bg-emerald-900/50 disabled:opacity-50"
            >
              <Filter className={`h-3.5 w-3.5 ${filterBusy ? 'animate-spin' : ''}`} />
              {filterBusy ? 'Filtering…' : 'Re-run Show Bible Filter'}
            </button>
          </div>

          <div>
            <label className="block text-xs text-slate-400">
              Show Bible
              <HelpTip label="Show Bible" text={SETTING_HELP.show_bible} />
            </label>
            <textarea
              rows={2}
              value={showBible}
              onChange={(e) => setShowBible(e.target.value)}
              placeholder='e.g. "Airs: on-the-road motorcycle travel, border crossings, campfires. Cuts: gear reviews, bike builds, unboxing, Q&A."'
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-100 placeholder-slate-500"
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <div>
              <label className="block text-xs text-slate-400">
                Channel Tempo
                <HelpTip label="Channel Tempo" text={SETTING_HELP.channel_tempo} />
              </label>
              <select
                value={channelTempo}
                onChange={(e) => setChannelTempo(e.target.value as ChannelTempo)}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100"
              >
                <option value="evergreen">Evergreen (6h poll, balanced)</option>
                <option value="news_desk">News Desk (1h poll, newest first)</option>
              </select>
            </div>
            <div>
              <label className="block text-xs text-slate-400">
                Max Video Age (hours)
                <HelpTip label="Max Video Age" text={SETTING_HELP.max_video_age_hours} />
              </label>
              <input
                type="number"
                min={1}
                value={maxVideoAgeHours}
                onChange={(e) => setMaxVideoAgeHours(e.target.value)}
                placeholder="No limit"
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100 placeholder-slate-500"
              />
              <div className="mt-1 flex flex-wrap gap-1">
                {[
                  { label: '1h', val: '1' },
                  { label: '6h', val: '6' },
                  { label: '24h', val: '24' },
                  { label: '72h', val: '72' },
                  { label: '7d', val: '168' },
                  { label: 'Any', val: '' },
                ].map((p) => (
                  <button
                    key={p.label}
                    type="button"
                    onClick={() => setMaxVideoAgeHours(p.val)}
                    className={`rounded px-1.5 py-0.5 text-[10px] font-medium transition ${
                      maxVideoAgeHours === p.val
                        ? 'bg-sky-600 text-white'
                        : 'bg-slate-800 text-slate-400 hover:bg-slate-700 hover:text-slate-200'
                    }`}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <label className="block text-xs text-slate-400">
                Scout Search Recency
                <HelpTip label="Scout Search Recency" text={SETTING_HELP.scout_recency} />
              </label>
              <select
                value={scoutRecency}
                onChange={(e) => setScoutRecency(e.target.value as ScoutRecency)}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100"
              >
                <option value="auto">Auto (News Desk = Week, Evergreen = Any)</option>
                <option value="hour">Last Hour (Breaking / Live Events)</option>
                <option value="today">Today (Last 24h)</option>
                <option value="week">This Week</option>
                <option value="month">This Month</option>
                <option value="any">Any Time (Classic / Archive)</option>
              </select>
            </div>
            <div>
              <label className="block text-xs text-slate-400">
                Event Expires At
                <HelpTip label="Event Expires At" text={SETTING_HELP.expires_at} />
              </label>
              <input
                type="datetime-local"
                value={expiresAtLocal}
                onChange={(e) => setExpiresAtLocal(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100"
              />
            </div>
            <div className="sm:col-span-2">
              <label className="block text-xs text-slate-400">
                Scout Topic (for overnight check)
                <HelpTip label="Scout Topic" text={SETTING_HELP.scout_topic} />
              </label>
              <input
                type="text"
                value={scoutTopic}
                onChange={(e) => setScoutTopic(e.target.value)}
                placeholder={name}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100 placeholder-slate-500"
              />
            </div>
          </div>

          <div className="flex flex-col gap-2 pt-1">
            <label className="inline-flex items-center gap-2 text-xs text-slate-300">
              <input
                type="checkbox"
                checked={overnightScout}
                onChange={(e) => setOvernightScout(e.target.checked)}
              />
              <span>
                Enable gentle overnight re-scouting
                <HelpTip label="Overnight Re-Scout" text={SETTING_HELP.overnight_scout_enabled} />
              </span>
            </label>
            <label
              className={`inline-flex items-center gap-2 pl-5 text-xs ${
                overnightScout ? 'text-emerald-300' : 'text-slate-500'
              }`}
            >
              <input
                type="checkbox"
                checked={overnightAutoApply}
                disabled={!overnightScout}
                onChange={(e) => setOvernightAutoApply(e.target.checked)}
              />
              <span>
                <strong>Director Auto-Pilot</strong> — auto-add discovered sources without waiting for approval
                <HelpTip label="Director Auto-Pilot" text={SETTING_HELP.overnight_scout_auto_apply} />
              </span>
            </label>
          </div>

          {filterNote && (
            <div className="rounded-lg border border-sky-800/60 bg-sky-950/30 px-3 py-1.5 text-xs text-sky-200">
              {filterNote}
            </div>
          )}
        </div>
        </SheetSection>
      )}

      {/* Assigned Subscriptions (YouTube VOD mode only) */}
      {channelMode === 'youtube' && (
      <SheetSection
        title={`Assigned YouTube Subscriptions (${sourceIds.length})`}
        summary={`${sourceIds.length} active`}
        defaultOpen={false}
      >
      <div className="space-y-2">
        <div className="text-xs font-medium uppercase tracking-wide text-slate-400">
          Assigned YouTube Subscriptions ({sourceIds.length})
        </div>
        {sources.length === 0 ? (
          <div className="text-xs text-slate-500">Import YouTube subscriptions first.</div>
        ) : (
          <div className="grid max-h-48 gap-1.5 overflow-y-auto rounded-lg border border-slate-800 bg-slate-950/60 p-2.5 sm:grid-cols-2">
            {sources.map((s) => (
              <label
                key={s.id}
                className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-xs text-slate-200 hover:bg-slate-900"
              >
                <input
                  type="checkbox"
                  checked={sourceIds.includes(s.id)}
                  onChange={() => toggleSource(s.id)}
                />
                <span className="truncate">{s.name}</span>
                {s.source_type === 'playlist' && (
                  <span className="ml-auto shrink-0 rounded bg-violet-950/80 px-1.5 py-0.5 text-[9px] font-semibold uppercase text-violet-300">
                    Playlist
                  </span>
                )}
              </label>
            ))}
          </div>
        )}
      </div>
      </SheetSection>
      )}

      {/* Post-Prime-Time Picker (YouTube VOD mode only) */}
      {channelMode === 'youtube' && (
      <SheetSection
        title="Post-Prime-Time Movies"
        summary={postPrimeSource === 'off' ? 'Off' : `${postPrimeSource} @ ${postPrimeStart}`}
        defaultOpen={false}
      >
      <div className="space-y-3">
        <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-slate-300">
          <Film className="h-4 w-4 text-sky-400" />
          Post-Prime-Time Programming
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label className="block text-xs text-slate-400">
              Source
              <HelpTip label="Post-Prime-Time Source" text={SETTING_HELP.post_prime_source} />
            </label>
            <select
              value={postPrimeSource}
              onChange={(e) => setPostPrimeSource(e.target.value as PostPrimeSource)}
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-sm text-slate-100"
            >
              <option value="off">Off (normal YouTube rotation)</option>
              <option value="plex_library_genre">Plex — Library + Genre</option>
              <option value="plex_playlist">Plex — Playlist</option>
              <option value="library_genre">Jellyfin — Library + Genre</option>
              <option value="playlist">Jellyfin — Playlist</option>
              <option value="yt_longform">YouTube Long-Form / Films</option>
            </select>
          </div>
          <div>
            <label className="block text-xs text-slate-400">
              Starts At
              <HelpTip label="Post-Prime Starts At" text={SETTING_HELP.post_prime_start} />
            </label>
            <input
              type="time"
              value={postPrimeStart}
              onChange={(e) => setPostPrimeStart(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-sm text-slate-100"
            />
          </div>
        </div>

        {(postPrimeSource === 'library_genre' || postPrimeSource === 'plex_library_genre') && (() => {
          const isPlex = postPrimeSource === 'plex_library_genre';
          const libs = isPlex ? plexLibs : jfLibs;
          const genres = isPlex ? plexGenres : jfGenres;
          const serverLabel = isPlex ? 'Plex' : 'Jellyfin';
          return (
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="block text-xs text-slate-400">{serverLabel} Library</label>
                {libs.length > 0 ? (
                  <select
                    value={libraryId}
                    onChange={(e) => setLibraryId(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-sm text-slate-100"
                  >
                    <option value="">Any library</option>
                    {libs.map((l) => (
                      <option key={l.id} value={l.id}>
                        {l.name}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    type="text"
                    value={libraryId}
                    onChange={(e) => setLibraryId(e.target.value)}
                    placeholder={`Library ID (configure ${serverLabel} in Settings)`}
                    className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-200"
                  />
                )}
              </div>
              <div>
                <label className="block text-xs text-slate-400">Genre</label>
                {genres.length > 0 ? (
                  <select
                    value={genre}
                    onChange={(e) => setGenre(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-sm text-slate-100"
                  >
                    <option value="">Any genre</option>
                    {genres.map((g) => (
                      <option key={g} value={g}>
                        {g}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    type="text"
                    value={genre}
                    onChange={(e) => setGenre(e.target.value)}
                    placeholder="e.g. Sci-Fi, Documentary"
                    className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-200"
                  />
                )}
              </div>
            </div>
          );
        })()}

        {(postPrimeSource === 'playlist' || postPrimeSource === 'plex_playlist') && (() => {
          const isPlex = postPrimeSource === 'plex_playlist';
          const playlists = isPlex ? plexPlaylists : jfPlaylists;
          const serverLabel = isPlex ? 'Plex' : 'Jellyfin';
          return (
            <div>
              <label className="block text-xs text-slate-400">{serverLabel} Playlist</label>
              {playlists.length > 0 ? (
                <select
                  value={playlistId}
                  onChange={(e) => setPlaylistId(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-sm text-slate-100"
                >
                  <option value="">Select playlist…</option>
                  {playlists.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="text"
                  value={playlistId}
                  onChange={(e) => setPlaylistId(e.target.value)}
                  placeholder={`Playlist ID (configure ${serverLabel} in Settings)`}
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-200"
                />
              )}
            </div>
          );
        })()}

        <label className="inline-flex items-center gap-2 text-xs text-slate-300">
          <input
            type="checkbox"
            checked={allowOverrun}
            onChange={(e) => setAllowOverrun(e.target.checked)}
          />
          <span>
            Always let movies finish (never hard-cut mid-movie)
            <HelpTip label="Allow Movie Overrun" text={SETTING_HELP.allow_movie_overrun} />
          </span>
        </label>
      </div>
      </SheetSection>
      )}

      {/* Dayparts (YouTube VOD mode only) */}
      {channelMode === 'youtube' && (
      <SheetSection
        title={`Dayparting Rules (${channel.dayparts.length})`}
        summary={channel.dayparts.length === 0 ? 'None' : `${channel.dayparts.length} block(s)`}
        defaultOpen={false}
      >
      <div className="space-y-3">
        <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-slate-300">
          <Clock className="h-4 w-4 text-sky-400" />
          Dayparting Rules
        </div>

        {channel.dayparts.length > 0 && (
          <div className="space-y-1.5">
            {channel.dayparts.map((dp) => (
              <div
                key={dp.id}
                className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-900/70 px-3 py-2 text-xs"
              >
                <div>
                  <span className="font-medium text-slate-100">{dp.name}</span>{' '}
                  <span className="font-mono text-sky-400">
                    {dp.start_time}–{dp.end_time}
                  </span>{' '}
                  <span className="text-slate-400">
                    · {Math.round(dp.min_duration_sec / 60)}m to{' '}
                    {dp.max_duration_sec > 0 ? `${Math.round(dp.max_duration_sec / 60)}m` : '∞'}
                    {dp.min_vote_ratio > 0 ? ` · min ratio ${Math.round(dp.min_vote_ratio * 100)}%` : ''}
                  </span>
                </div>
                <button
                  onClick={() => void dpState.onDelete(dp.id)}
                  className="text-rose-400 hover:text-rose-300"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}

        <div className="grid gap-2 sm:grid-cols-6 items-end pt-2">
          <div className="sm:col-span-2">
            <label className="block text-[11px] text-slate-400">Block Name</label>
            <input
              type="text"
              value={dpState.dpName}
              onChange={(e) => dpState.setDpName(e.target.value)}
              className="mt-0.5 w-full rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-slate-100"
            />
          </div>
          <div>
            <label className="block text-[11px] text-slate-400">Start</label>
            <input
              type="time"
              value={dpState.dpStart}
              onChange={(e) => dpState.setDpStart(e.target.value)}
              className="mt-0.5 w-full rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-slate-100"
            />
          </div>
          <div>
            <label className="block text-[11px] text-slate-400">End</label>
            <input
              type="time"
              value={dpState.dpEnd}
              onChange={(e) => dpState.setDpEnd(e.target.value)}
              className="mt-0.5 w-full rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-slate-100"
            />
          </div>
          <div>
            <label className="block text-[11px] text-slate-400">Min / Max (m)</label>
            <div className="mt-0.5 flex gap-1">
              <input
                type="number"
                min={0}
                value={dpState.dpMinMin}
                onChange={(e) => dpState.setDpMinMin(e.target.value)}
                className="w-1/2 rounded border border-slate-700 bg-slate-900 px-1.5 py-1 text-xs text-slate-100"
              />
              <input
                type="number"
                min={0}
                value={dpState.dpMaxMin}
                onChange={(e) => dpState.setDpMaxMin(e.target.value)}
                className="w-1/2 rounded border border-slate-700 bg-slate-900 px-1.5 py-1 text-xs text-slate-100"
              />
            </div>
          </div>
          <div>
            <button
              onClick={() => void dpState.onAdd()}
              className="w-full rounded bg-slate-800 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
            >
              + Add
            </button>
          </div>
        </div>
      </div>
      </SheetSection>
      )}
      </div>
    </div>
  );
}

function SheetSection({
  title,
  summary,
  defaultOpen = false,
  children,
}: {
  title: string;
  summary?: string;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`flex w-full items-center justify-between gap-3 px-5 py-3.5 text-left transition ${
          open ? 'bg-white text-[#18181b]' : 'bg-[#fafaf9] text-zinc-700 hover:bg-zinc-100/80'
        }`}
      >
        <div className="flex items-center gap-2 text-sm font-bold">
          {open ? (
            <ChevronDown className="h-4 w-4 text-[#1d4ed8]" />
          ) : (
            <ChevronRight className="h-4 w-4 text-zinc-400" />
          )}
          <span>{title}</span>
        </div>
        {summary && <span className="text-xs font-medium text-zinc-500">{summary}</span>}
      </button>
      {open && <div className="px-5 pb-5 pt-1">{children}</div>}
    </div>
  );
}
