import { useEffect, useState } from 'react';
import { Save, ShieldAlert, Clock, Server, Cpu, Sparkles } from 'lucide-react';
import { api } from '../api';
import type { AppSettings, HwAccelMode, LlmProvider, VoteBouncerAction } from '../types';

export function SettingsView() {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [jfTest, setJfTest] = useState<string | null>(null);
  const [plexTest, setPlexTest] = useState<string | null>(null);

  useEffect(() => {
    void api.getSettings().then(setSettings);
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
        </label>
        <div className="grid max-w-sm grid-cols-2 gap-3">
          <div>
            <label className="block text-xs text-slate-400">Window Start</label>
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
            <span>Minimum Upvote Ratio</span>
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
            <label className="block text-xs text-slate-400">Low-Scoring Video Action</label>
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
            <label className="block text-xs text-slate-400">Graveyard Shift Starts</label>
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
            <label className="block text-xs text-slate-400">Provider</label>
            <select
              value={settings.llm_provider}
              onChange={(e) => setSettings({ ...settings, llm_provider: e.target.value as LlmProvider })}
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100"
            >
              <option value="disabled">Disabled</option>
              <option value="openai">OpenAI / OpenAI-Compatible (OpenRouter, Ollama)</option>
              <option value="anthropic">Anthropic (Claude)</option>
              <option value="gemini">Google Gemini</option>
            </select>
          </div>
          <div>
            <label className="block text-xs text-slate-400">Model (optional override)</label>
            <input
              type="text"
              value={settings.llm_model}
              disabled={settings.llm_provider === 'disabled'}
              onChange={(e) => setSettings({ ...settings, llm_model: e.target.value })}
              placeholder={
                settings.llm_provider === 'anthropic'
                  ? 'claude-3-5-haiku-latest'
                  : settings.llm_provider === 'gemini'
                    ? 'gemini-2.0-flash'
                    : 'gpt-4o-mini'
              }
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100 placeholder-slate-500 disabled:opacity-40"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-400">API Key</label>
            <input
              type="password"
              value={settings.llm_api_key}
              disabled={settings.llm_provider === 'disabled'}
              onChange={(e) => setSettings({ ...settings, llm_api_key: e.target.value })}
              placeholder="Or set LLM_API_KEY env var"
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100 placeholder-slate-500 disabled:opacity-40"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-400">Base URL (optional — e.g. Ollama / OpenRouter)</label>
            <input
              type="text"
              value={settings.llm_base_url}
              disabled={settings.llm_provider === 'disabled'}
              onChange={(e) => setSettings({ ...settings, llm_base_url: e.target.value })}
              placeholder="Leave blank for provider default"
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100 placeholder-slate-500 disabled:opacity-40"
            />
          </div>
        </div>
      </div>

      {/* Hardware Acceleration */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
          <Cpu className="h-4 w-4 text-emerald-400" />
          Hardware Transcoding (GPU Acceleration)
        </div>
        <p className="text-xs text-slate-400">
          Offload live MPEG-TS H.264 encoding to your GPU (e.g. NVIDIA Quadro P1000 via NVENC). Automatically falls back to CPU if hardware encoding is unavailable.
        </p>
        <div className="max-w-sm">
          <label className="block text-xs text-slate-400">Encoder Mode</label>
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
      </div>

      {/* Plex Integration */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
          <Server className="h-4 w-4 text-amber-400" />
          Plex Media Server (Post-Prime-Time Movies & Playlists)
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

      {/* Jellyfin Integration */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
          <Server className="h-4 w-4 text-purple-400" />
          Jellyfin Server (Optional — for Post-Prime-Time Movies)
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
    </div>
  );
}
