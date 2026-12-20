import { useEffect, useState } from 'react';
import { Save, ShieldAlert, Clock, Server, Cpu, Sparkles, Bell, ArrowRight, Tv, Subtitles } from 'lucide-react';
import { api } from '../api';
import { SETTING_HELP } from '../lib/settingHelp';
import { HelpTip } from './HelpTip';
import type {
  AppSettings,
  ArrQualityProfileInfo,
  HwAccelMode,
  LlmProvider,
  RatingsReviewResponse,
  StreamQuality,
  SubtitleLanguagePref,
  VoteBouncerAction,
  YoutubeSubtitleMode,
} from '../types';

export function SettingsView({ onOpenDirector }: { onOpenDirector?: () => void }) {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [jfTest, setJfTest] = useState<string | null>(null);
  const [plexTest, setPlexTest] = useState<string | null>(null);
  const [paseoTest, setPaseoTest] = useState<string | null>(null);
  const [sonarrTest, setSonarrTest] = useState<string | null>(null);
  const [radarrTest, setRadarrTest] = useState<string | null>(null);
  const [copyarrTest, setCopyarrTest] = useState<string | null>(null);
  const [sonarrProfiles, setSonarrProfiles] = useState<ArrQualityProfileInfo[]>([]);
  const [radarrProfiles, setRadarrProfiles] = useState<ArrQualityProfileInfo[]>([]);
  const [runningReview, setRunningReview] = useState(false);
  const [reviewResult, setReviewResult] = useState<RatingsReviewResponse | null>(null);
  const [reviewError, setReviewError] = useState<string | null>(null);

  useEffect(() => {
    void api.getSettings().then((s) => {
      setSettings(s);
      if (s.sonarr_url && s.sonarr_api_key) {
        void api.getSonarrProfiles().then(setSonarrProfiles).catch(() => {});
      }
      if (s.radarr_url && s.radarr_api_key) {
        void api.getRadarrProfiles().then(setRadarrProfiles).catch(() => {});
      }
    });
  }, []);

  if (!settings) {
    return <div className="text-sm text-slate-400">Loading settings…</div>;
  }

  const handleSave = async () => {
    setSaving(true);
    setNotice(null);
    try {
      const updated = await api.updateSettings(settings);
      setSettings(updated);
      setNotice('Settings saved. Vote bouncer statuses were re-evaluated.');
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  };

  const handleTestJellyfin = async () => {
    setJfTest('Testing connection…');
    const res = await api.testJellyfin(settings.jellyfin_url, settings.jellyfin_api_key);
    setJfTest(
      res.ok
        ? `Connected to ${res.serverName ?? 'Jellyfin'} (v${res.version ?? '?'})`
        : `Connection failed: ${res.error}`,
    );
  };

  const handleTestPlex = async () => {
    setPlexTest('Testing connection…');
    const res = await api.testPlex(settings.plex_url, settings.plex_token);
    setPlexTest(
      res.ok
        ? `Connected to ${res.serverName ?? 'Plex'} (v${res.version ?? '?'})`
        : `Connection failed: ${res.error}`,
    );
  };

  const handleTestPaseo = async () => {
    setPaseoTest('Testing Paseo daemon…');
    const res = await api.testPaseo(settings.llm_base_url, settings.llm_api_key);
    setPaseoTest(
      res.ok
        ? `Connected to Paseo v${res.daemonVersion ?? '?'} (available: ${(res.providers ?? []).join(', ') || 'none'})`
        : `Connection failed: ${res.error}`,
    );
  };

  const handleTestSonarr = async () => {
    setSonarrTest('Testing Sonarr…');
    const res = await api.testSonarr(settings.sonarr_url, settings.sonarr_api_key);
    setSonarrTest(
      res.ok
        ? `Connected to Sonarr v${res.version ?? '?'} (${(res.indexers ?? []).length} indexers)`
        : `Connection failed: ${res.error}`,
    );
  };

  const handleTestRadarr = async () => {
    setRadarrTest('Testing Radarr…');
    const res = await api.testRadarr(settings.radarr_url, settings.radarr_api_key);
    setRadarrTest(
      res.ok
        ? `Connected to Radarr v${res.version ?? '?'} (${(res.indexers ?? []).length} indexers)`
        : `Connection failed: ${res.error}`,
    );
  };

  const handleTestCopyarr = async () => {
    setCopyarrTest('Testing Copyarr…');
    const res = await api.testCopyarr(settings.copyarr_url);
    setCopyarrTest(
      res.reachable
        ? `Connected to Copyarr (Queue: ${res.queueJobs}, Done: ${res.doneJobs})`
        : `Connection failed: ${res.error ?? 'Unreachable'}`,
    );
  };

  const handleRunDirectorReview = async () => {
    setRunningReview(true);
    setReviewError(null);
    setReviewResult(null);
    try {
      // Persist any unsaved webhook/URL/LLM edits before triggering
      const saved = await api.updateSettings(settings);
      setSettings(saved);
      const res = await api.runDirectorReviewNow();
      setReviewResult(res);
      setSettings(await api.getSettings());
    } catch (err) {
      let msg = err instanceof Error ? err.message : 'Director review failed';
      try {
        const parsed = JSON.parse(msg) as { error?: string };
        if (parsed.error) msg = parsed.error;
      } catch {
        // plain string
      }
      setReviewError(msg);
    } finally {
      setRunningReview(false);
    }
  };

  return (
    <div className="space-y-6 max-w-3xl">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-xl font-semibold text-slate-100">System Settings</h2>
          <p className="text-sm text-slate-400">
            Configure daily schedule reset, Vote-Ratio Bouncer, and Jellyfin integration.
          </p>
        </div>
        <button
          onClick={handleSave}
          disabled={saving}
          className="inline-flex items-center gap-2 rounded-lg bg-sky-600 px-4 py-2 text-sm font-medium text-white hover:bg-sky-500 disabled:opacity-50"
        >
          <Save className="h-4 w-4" />
          {saving ? 'Saving…' : 'Save Settings'}
        </button>
      </div>

      {notice && (
        <div className="rounded-lg border border-sky-800/60 bg-sky-950/40 px-4 py-2.5 text-sm text-sky-200">
          {notice}
        </div>
      )}

      {/* Daily Reset / Maintenance Window */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
          <Clock className="h-4 w-4 text-sky-400" />
          Daily Reset / Maintenance Window
        </div>
        <p className="text-xs text-slate-400">
          Absorbs late-night movie overruns, realigns the clock-anchored schedule, and generates the next 24 hours of XMLTV.
        </p>
        <label className="inline-flex items-center gap-2.5 text-sm text-slate-200">
          <input
            type="checkbox"
            checked={settings.maintenance_enabled}
            onChange={(e) => setSettings({ ...settings, maintenance_enabled: e.target.checked })}
          />
          Enable daily maintenance window
          <HelpTip label="Daily Maintenance Window" text={SETTING_HELP.maintenance_enabled} />
        </label>
        <div className="grid max-w-sm grid-cols-2 gap-3">
          <div>
            <label className="block text-xs text-slate-400">
              Window Start
              <HelpTip label="Maintenance Window" text={SETTING_HELP.maintenance_window} />
            </label>
            <input
              type="time"
              value={settings.maintenance_start}
              disabled={!settings.maintenance_enabled}
              onChange={(e) => setSettings({ ...settings, maintenance_start: e.target.value })}
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100 disabled:opacity-40"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-400">Window End</label>
            <input
              type="time"
              value={settings.maintenance_end}
              disabled={!settings.maintenance_enabled}
              onChange={(e) => setSettings({ ...settings, maintenance_end: e.target.value })}
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100 disabled:opacity-40"
            />
          </div>
        </div>
      </div>

      {/* Vote-Ratio Bouncer */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
          <ShieldAlert className="h-4 w-4 text-amber-400" />
          Vote-Ratio Bouncer (Quality Filter)
        </div>
        <p className="text-xs text-slate-400">
          Uses the Return YouTube Dislike (RYD) API with a like-to-view ratio fallback to filter low-quality videos.
        </p>

        <div>
          <div className="flex items-center justify-between text-xs text-slate-300">
            <span>
              Minimum Upvote Ratio
              <HelpTip label="Minimum Upvote Ratio" text={SETTING_HELP.vote_bouncer_min_ratio} />
            </span>
            <span className="font-mono font-semibold text-sky-400">
              {Math.round(settings.vote_bouncer_min_ratio * 100)}%
            </span>
          </div>
          <input
            type="range"
            min={0.5}
            max={0.98}
            step={0.01}
            value={settings.vote_bouncer_min_ratio}
            onChange={(e) =>
              setSettings({ ...settings, vote_bouncer_min_ratio: Number(e.target.value) })
            }
            className="mt-2 w-full accent-sky-500"
          />
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label className="block text-xs text-slate-400">
              Low-Scoring Video Action
              <HelpTip label="Low-Scoring Video Action" text={SETTING_HELP.vote_bouncer_action} />
            </label>
            <select
              value={settings.vote_bouncer_action}
              onChange={(e) =>
                setSettings({ ...settings, vote_bouncer_action: e.target.value as VoteBouncerAction })
              }
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100"
            >
              <option value="graveyard">Banish to Graveyard Shift</option>
              <option value="block">Block completely</option>
              <option value="allow">Allow (disable filtering)</option>
            </select>
          </div>
          <div>
            <label className="block text-xs text-slate-400">
              Graveyard Shift Starts
              <HelpTip label="Graveyard Shift Starts" text={SETTING_HELP.graveyard_start_hour} />
            </label>
            <input
              type="time"
              value={settings.graveyard_start_hour}
              disabled={settings.vote_bouncer_action !== 'graveyard'}
              onChange={(e) => setSettings({ ...settings, graveyard_start_hour: e.target.value })}
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100 disabled:opacity-40"
            />
          </div>
        </div>
      </div>

      {/* AI Provider (LLM) */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
          <Sparkles className="h-4 w-4 text-sky-400" />
          AI Provider (Clickbait Title Rewriter & TV Director)
        </div>
        <p className="text-xs text-slate-400">
          Optional LLM provider for opt-in EPG title rewriting during RSS ingest. Never called during live streaming or XMLTV serving.
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label className="block text-xs text-slate-400">
              Provider
              <HelpTip label="AI Provider" text={SETTING_HELP.llm_provider} />
            </label>
            <select
              value={settings.llm_provider}
              onChange={(e) => setSettings({ ...settings, llm_provider: e.target.value as LlmProvider })}
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100"
            >
              <option value="disabled">Disabled</option>
              <option value="paseo">Paseo (Subscription-backed agents — no API key)</option>
              <option value="openai">OpenAI / OpenAI-Compatible (OpenRouter, Ollama)</option>
              <option value="anthropic">Anthropic (Claude API Key)</option>
              <option value="gemini">Google Gemini (API Key)</option>
            </select>
          </div>
          <div>
            <label className="block text-xs text-slate-400">
              {settings.llm_provider === 'paseo'
                ? 'Paseo Provider / Model (optional)'
                : 'Model (optional override)'}
              <HelpTip label="AI Model" text={SETTING_HELP.llm_model} />
            </label>
            <input
              type="text"
              value={settings.llm_model}
              disabled={settings.llm_provider === 'disabled'}
              onChange={(e) => setSettings({ ...settings, llm_model: e.target.value })}
              placeholder={
                settings.llm_provider === 'paseo'
                  ? 'antigravity/gemini-4-neon (or claude/haiku, codex/gpt-5.4)'
                  : settings.llm_provider === 'anthropic'
                    ? 'claude-3-5-haiku-latest'
                    : settings.llm_provider === 'gemini'
                      ? 'gemini-2.0-flash'
                      : 'gpt-4o-mini'
              }
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100 placeholder-slate-500 disabled:opacity-40"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-400">
              {settings.llm_provider === 'paseo'
                ? 'Paseo Daemon Password (if required — or PASEO_PASSWORD env)'
                : 'API Key'}
            </label>
            <input
              type="password"
              value={settings.llm_api_key}
              disabled={settings.llm_provider === 'disabled'}
              onChange={(e) => setSettings({ ...settings, llm_api_key: e.target.value })}
              placeholder={
                settings.llm_provider === 'paseo'
                  ? 'Leave blank if daemon has no password'
                  : 'Or set LLM_API_KEY env var'
              }
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100 placeholder-slate-500 disabled:opacity-40"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-400">
              {settings.llm_provider === 'paseo'
                ? 'Paseo Daemon Host (e.g. 192.168.50.50:6767 or PASEO_HOST env)'
                : 'Base URL (optional — e.g. Ollama / OpenRouter)'}
            </label>
            <input
              type="text"
              value={settings.llm_base_url}
              disabled={settings.llm_provider === 'disabled'}
              onChange={(e) => setSettings({ ...settings, llm_base_url: e.target.value })}
              placeholder={
                settings.llm_provider === 'paseo'
                  ? '192.168.50.50:6767'
                  : 'Leave blank for provider default'
              }
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100 placeholder-slate-500 disabled:opacity-40"
            />
          </div>
        </div>
        {settings.llm_provider === 'paseo' && (
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => void handleTestPaseo()}
              className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
            >
              Test Paseo Connection
            </button>
            {paseoTest && <span className="text-xs text-slate-300">{paseoTest}</span>}
          </div>
        )}
      </div>

      {/* 14-Day Director Ratings Memo (Discord Webhook) */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
            <Bell className="h-4 w-4 text-sky-400" />
            14-Day Director Ratings Memo (Discord Webhook)
          </div>
          {settings.director_last_review_at && (
            <span className="text-[11px] text-slate-400">
              Last review: {new Date(settings.director_last_review_at).toLocaleString()}
            </span>
          )}
        </div>
        <p className="text-xs text-slate-400">
          Every 14 days, the TV Director reviews real watch-time stats (ignoring &lt;15s flips), sends a short ratings memo to Discord via plain HTTP webhook, and saves any suggested lineup tweaks as a pending draft.
        </p>
        <label className="inline-flex items-center gap-2.5 text-sm text-slate-200">
          <input
            type="checkbox"
            checked={settings.director_review_enabled}
            onChange={(e) => setSettings({ ...settings, director_review_enabled: e.target.checked })}
          />
          Enable scheduled 14-day Director Ratings Memo
          <HelpTip label="14-Day Director Ratings Memo" text={SETTING_HELP.director_review_enabled} />
        </label>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label className="block text-xs text-slate-400">
              Discord Webhook URL
              <HelpTip label="Discord Webhook URL" text={SETTING_HELP.discord_webhook_url} />
            </label>
            <input
              type="password"
              value={settings.discord_webhook_url}
              onChange={(e) => setSettings({ ...settings, discord_webhook_url: e.target.value })}
              placeholder="https://discord.com/api/webhooks/... (or DISCORD_WEBHOOK_URL env)"
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100 placeholder-slate-500"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-400">
              FlowTube Public URL (link in Discord memo)
              <HelpTip label="FlowTube Public URL" text={SETTING_HELP.flowtube_public_url} />
            </label>
            <input
              type="text"
              value={settings.flowtube_public_url}
              onChange={(e) => setSettings({ ...settings, flowtube_public_url: e.target.value })}
              placeholder="http://192.168.50.50:8484 (or FLOWTUBE_PUBLIC_URL env)"
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100 placeholder-slate-500"
            />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => void handleRunDirectorReview()}
            disabled={runningReview}
            className="inline-flex items-center gap-1.5 rounded-lg border border-sky-700/70 bg-sky-950/60 px-3.5 py-1.5 text-xs font-medium text-sky-200 hover:bg-sky-900/60 disabled:opacity-50"
          >
            <Sparkles className={`h-3.5 w-3.5 ${runningReview ? 'animate-spin' : ''}`} />
            {runningReview ? 'Running Director Review…' : 'Run Director Review Now'}
          </button>
        </div>

        {reviewError && (
          <div className="rounded-lg border border-rose-900/60 bg-rose-950/40 px-3 py-2 text-xs text-rose-200">
            {reviewError}
          </div>
        )}

        {reviewResult && (
          <div className="space-y-2 rounded-lg border border-sky-900/60 bg-slate-950/80 p-3.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-sky-300">Ratings Memo Generated</span>
              <span className={reviewResult.webhookSent ? 'text-emerald-400' : 'text-amber-300'}>
                {reviewResult.webhookSent
                  ? `Discord webhook delivered (HTTP ${reviewResult.webhookStatus ?? 204})`
                  : reviewResult.webhookError || 'Webhook not sent'}
              </span>
            </div>
            <p className="whitespace-pre-line text-slate-200">{reviewResult.memo}</p>
            {reviewResult.draft && onOpenDirector && (
              <button
                type="button"
                onClick={onOpenDirector}
                className="inline-flex items-center gap-1 text-sky-400 hover:underline pt-1"
              >
                Review Pending Draft #{reviewResult.draft.id} in Channels
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        )}
      </div>

      {/* Hardware Acceleration & Stream Quality */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
          <Cpu className="h-4 w-4 text-emerald-400" />
          Hardware Transcoding &amp; Stream Quality
        </div>
        <p className="text-xs text-slate-400">
          Offload live MPEG-TS H.264 decoding/encoding to your GPU (e.g. NVIDIA Quadro P1000 via NVDEC/NVENC) and choose the target YouTube source &amp; broadcast resolution.
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label className="block text-xs text-slate-400">
              Encoder Mode
              <HelpTip label="Encoder Mode" text={SETTING_HELP.hw_accel} />
            </label>
            <select
              value={settings.hw_accel}
              onChange={(e) => setSettings({ ...settings, hw_accel: e.target.value as HwAccelMode })}
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100"
            >
              <option value="auto">Auto (Prefer NVIDIA NVENC → VAAPI → CPU)</option>
              <option value="nvenc">NVIDIA NVENC (h264_nvenc)</option>
              <option value="vaapi">VAAPI (/dev/dri/renderD128)</option>
              <option value="cpu">CPU Only (libx264)</option>
            </select>
          </div>
          <div>
            <label className="block text-xs text-slate-400">
              YouTube Stream Quality
              <HelpTip label="YouTube Stream Quality" text={SETTING_HELP.yt_stream_quality} />
            </label>
            <select
              value={settings.yt_stream_quality}
              onChange={(e) =>
                setSettings({ ...settings, yt_stream_quality: e.target.value as StreamQuality })
              }
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100"
            >
              <option value="480p">480p SD (1.5 Mbps — lowest bandwidth &amp; GPU load)</option>
              <option value="720p">720p HD (3.5 Mbps — recommended for cable TV)</option>
              <option value="1080p">1080p Full HD (6.0 Mbps — sharp picture)</option>
              <option value="1440p">1440p QHD (10 Mbps — prefers VP9, higher load)</option>
              <option value="4k">4K UHD 2160p (16 Mbps — prefers VP9, highest load)</option>
            </select>
          </div>
        </div>
      </div>

      {/* Global Subtitles / Closed Captions */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
          <Subtitles className="h-4 w-4 text-sky-400" />
          Subtitles / Closed Captions (Global)
        </div>
        <p className="text-xs text-slate-400">
          Burns subtitles directly into the live MPEG-TS stream so captions work everywhere (/watch, Plex, Jellyfin, Xbox Edge). Changing this applies immediately to active streams.
        </p>
        <label className="inline-flex items-center gap-2.5 text-sm text-slate-200">
          <input
            type="checkbox"
            checked={settings.subtitles_enabled}
            onChange={(e) => setSettings({ ...settings, subtitles_enabled: e.target.checked })}
          />
          Enable subtitles globally across all channels
          <HelpTip label="Global Subtitles" text={SETTING_HELP.subtitles_enabled} />
        </label>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label className="block text-xs text-slate-400">
              Subtitle Language Priority
              <HelpTip label="Subtitle Language Priority" text={SETTING_HELP.subtitles_language} />
            </label>
            <select
              value={settings.subtitles_language}
              onChange={(e) =>
                setSettings({
                  ...settings,
                  subtitles_language: e.target.value as SubtitleLanguagePref,
                })
              }
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100"
            >
              <option value="eng,dan">English → Danish fallback</option>
              <option value="eng">English only</option>
              <option value="dan,eng">Danish → English fallback</option>
              <option value="dan">Danish only</option>
            </select>
          </div>
          <div>
            <label className="block text-xs text-slate-400">
              YouTube Captions
              <HelpTip label="YouTube Captions" text={SETTING_HELP.subtitles_youtube_mode} />
            </label>
            <select
              value={settings.subtitles_youtube_mode}
              onChange={(e) =>
                setSettings({
                  ...settings,
                  subtitles_youtube_mode: e.target.value as YoutubeSubtitleMode,
                })
              }
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100"
            >
              <option value="auto">Manual + auto-captions (recommended)</option>
              <option value="manual">Manual captions only</option>
              <option value="off">Plex only (skip YouTube)</option>
            </select>
          </div>
        </div>
      </div>

      {/* Plex Integration */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
          <Server className="h-4 w-4 text-amber-400" />
          Plex Media Server (Post-Prime-Time Movies & Playlists)
          <HelpTip label="Plex Media Server" text={SETTING_HELP.plex_server} />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label className="block text-xs text-slate-400">Plex Server URL</label>
            <input
              type="text"
              value={settings.plex_url}
              onChange={(e) => setSettings({ ...settings, plex_url: e.target.value })}
              placeholder="http://192.168.50.50:32400"
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100 placeholder-slate-500"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-400">X-Plex-Token</label>
            <input
              type="password"
              value={settings.plex_token}
              onChange={(e) => setSettings({ ...settings, plex_token: e.target.value })}
              placeholder="Paste X-Plex-Token"
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100 placeholder-slate-500"
            />
          </div>
        </div>
        <div className="flex items-center gap-3">
          <button
            onClick={() => void handleTestPlex()}
            className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
          >
            Test Plex Connection
          </button>
          {plexTest && <span className="text-xs text-slate-300">{plexTest}</span>}
        </div>
      </div>

      {/* Xtream Codes API (Xbox / Smart TV / IPTV Apps) */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
          <Tv className="h-4 w-4 text-sky-400" />
          Xtream Codes API (Xbox / IPTV Apps)
          <HelpTip label="Xtream Codes API" text={SETTING_HELP.xtream_codes} />
        </div>
        <p className="text-xs text-slate-400">
          Use Server URL{' '}
          <code className="rounded bg-slate-800 px-1.5 py-0.5 text-sky-300">
            {typeof window !== 'undefined' ? window.location.origin : 'http://localhost:8484'}
          </code>{' '}
          in any Xtream-compatible IPTV app. No password length or complexity requirements — leave the password blank to accept any password on your LAN.
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label className="block text-xs text-slate-400">Xtream Username</label>
            <input
              type="text"
              value={settings.xtream_username}
              onChange={(e) => setSettings({ ...settings, xtream_username: e.target.value })}
              placeholder="flowtube (or blank for any)"
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100 placeholder-slate-500"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-400">Xtream Password</label>
            <input
              type="text"
              value={settings.xtream_password}
              onChange={(e) => setSettings({ ...settings, xtream_password: e.target.value })}
              placeholder="Any password (or blank to accept anything)"
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100 placeholder-slate-500"
            />
          </div>
        </div>
      </div>

      {/* Jellyfin Integration */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
          <Server className="h-4 w-4 text-purple-400" />
          Jellyfin Server (Optional — for Post-Prime-Time Movies)
          <HelpTip label="Jellyfin Server" text={SETTING_HELP.jellyfin_server} />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label className="block text-xs text-slate-400">Jellyfin URL</label>
            <input
              type="text"
              value={settings.jellyfin_url}
              onChange={(e) => setSettings({ ...settings, jellyfin_url: e.target.value })}
              placeholder="http://192.168.1.10:8096"
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100 placeholder-slate-500"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-400">Jellyfin API Key</label>
            <input
              type="password"
              value={settings.jellyfin_api_key}
              onChange={(e) => setSettings({ ...settings, jellyfin_api_key: e.target.value })}
              placeholder="Paste API key from Jellyfin Dashboard"
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100 placeholder-slate-500"
            />
          </div>
        </div>
        <div className="flex items-center gap-3">
          <button
            onClick={() => void handleTestJellyfin()}
            className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
          >
            Test Connection
          </button>
          {jfTest && <span className="text-xs text-slate-300">{jfTest}</span>}
        </div>
      </div>

      {/* Director's Acquisitions Desk (Sonarr + Radarr + Copyarr) */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
          <Server className="h-4 w-4 text-emerald-400" />
          Director’s Acquisitions Desk (Sonarr · Radarr · Copyarr)
        </div>
        <p className="text-xs text-slate-400">
          Connects the Season-by-Season TV Syndicator and Friday Night Movie Scout. Manage Allowed Public Indexers and Dry-Run vs Auto-Pilot mode in the <strong>Acquisitions</strong> tab.
        </p>

        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label className="block text-xs text-slate-400">Sonarr URL</label>
            <input
              type="text"
              value={settings.sonarr_url}
              onChange={(e) => setSettings({ ...settings, sonarr_url: e.target.value })}
              placeholder="http://192.168.50.50:8989"
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100 placeholder-slate-500"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-400">Sonarr API Key</label>
            <input
              type="password"
              value={settings.sonarr_api_key}
              onChange={(e) => setSettings({ ...settings, sonarr_api_key: e.target.value })}
              placeholder="Sonarr API Key"
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100 placeholder-slate-500"
            />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button
            onClick={() => void handleTestSonarr()}
            className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
          >
            Test Sonarr
          </button>
          <div className="flex items-center gap-2">
            <label className="text-xs text-slate-400">Quality Profile</label>
            <select
              value={settings.sonarr_quality_profile_id}
              onChange={(e) =>
                setSettings({ ...settings, sonarr_quality_profile_id: Number(e.target.value) || 0 })
              }
              className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs text-slate-100"
            >
              <option value={0}>Auto (HD - 720p/1080p)</option>
              {sonarrProfiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
          {sonarrTest && <span className="text-xs text-slate-300">{sonarrTest}</span>}
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label className="block text-xs text-slate-400">Radarr URL</label>
            <input
              type="text"
              value={settings.radarr_url}
              onChange={(e) => setSettings({ ...settings, radarr_url: e.target.value })}
              placeholder="http://192.168.50.50:7878"
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100 placeholder-slate-500"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-400">Radarr API Key</label>
            <input
              type="password"
              value={settings.radarr_api_key}
              onChange={(e) => setSettings({ ...settings, radarr_api_key: e.target.value })}
              placeholder="Radarr API Key"
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100 placeholder-slate-500"
            />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button
            onClick={() => void handleTestRadarr()}
            className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
          >
            Test Radarr
          </button>
          <div className="flex items-center gap-2">
            <label className="text-xs text-slate-400">Quality Profile</label>
            <select
              value={settings.radarr_quality_profile_id}
              onChange={(e) =>
                setSettings({ ...settings, radarr_quality_profile_id: Number(e.target.value) || 0 })
              }
              className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs text-slate-100"
            >
              <option value={0}>Auto (HD - 720p/1080p)</option>
              {radarrProfiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
          {radarrTest && <span className="text-xs text-slate-300">{radarrTest}</span>}
        </div>

        <div>
          <label className="block text-xs text-slate-400">Copyarr URL</label>
          <div className="mt-1 flex items-center gap-2">
            <input
              type="text"
              value={settings.copyarr_url}
              onChange={(e) => setSettings({ ...settings, copyarr_url: e.target.value })}
              placeholder="http://192.168.50.50:8686"
              className="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100 placeholder-slate-500"
            />
            <button
              onClick={() => void handleTestCopyarr()}
              className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
            >
              Test Copyarr
            </button>
          </div>
          {copyarrTest && <div className="mt-1 text-xs text-slate-300">{copyarrTest}</div>}
        </div>

        <div className="grid gap-3 border-t border-slate-800 pt-4 sm:grid-cols-5">
          <div>
            <label className="block text-xs text-slate-400">Max TV Seasons</label>
            <input
              type="number"
              min={1}
              max={10}
              value={settings.acq_max_active_seasons}
              onChange={(e) =>
                setSettings({ ...settings, acq_max_active_seasons: Math.max(1, Number(e.target.value) || 4) })
              }
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-400">Weekly Movies</label>
            <input
              type="number"
              min={1}
              max={15}
              value={settings.acq_max_weekly_movies}
              onChange={(e) =>
                setSettings({ ...settings, acq_max_weekly_movies: Math.max(1, Number(e.target.value) || 3) })
              }
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-400">Budget Cap (GB)</label>
            <input
              type="number"
              min={10}
              max={2000}
              value={settings.acq_max_budget_gb}
              onChange={(e) =>
                setSettings({ ...settings, acq_max_budget_gb: Math.max(10, Number(e.target.value) || 200) })
              }
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-400">Stall Timeout (h)</label>
            <input
              type="number"
              min={1}
              max={240}
              value={settings.acq_stall_timeout_hours}
              onChange={(e) =>
                setSettings({ ...settings, acq_stall_timeout_hours: Math.max(1, Number(e.target.value) || 48) })
              }
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-400">Min Seeders</label>
            <input
              type="number"
              min={1}
              max={100}
              value={settings.acq_min_seeders}
              onChange={(e) =>
                setSettings({ ...settings, acq_min_seeders: Math.max(1, Number(e.target.value) || 3) })
              }
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100"
            />
          </div>
        </div>
      </div>
    </div>
  );
}
