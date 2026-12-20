import type { DB } from '../db/index.js';

export type VoteBouncerAction = 'block' | 'graveyard' | 'allow';
export type HwAccelMode = 'auto' | 'nvenc' | 'vaapi' | 'cpu';
export type StreamQuality = '480p' | '720p' | '1080p' | '1440p' | '4k';
export type SubtitleLanguagePref = 'eng,dan' | 'eng' | 'dan,eng' | 'dan';
export type YoutubeSubtitleMode = 'auto' | 'manual' | 'off';
export type LlmProvider = 'disabled' | 'openai' | 'anthropic' | 'gemini' | 'paseo';

export interface AppSettings {
  maintenance_enabled: boolean;
  maintenance_start: string;
  maintenance_end: string;
  vote_bouncer_min_ratio: number;
  vote_bouncer_action: VoteBouncerAction;
  graveyard_start_hour: string;
  jellyfin_url: string;
  jellyfin_api_key: string;
  plex_url: string;
  plex_token: string;
  hw_accel: HwAccelMode;
  yt_stream_quality: StreamQuality;
  subtitles_enabled: boolean;
  subtitles_language: SubtitleLanguagePref;
  subtitles_youtube_mode: YoutubeSubtitleMode;
  llm_provider: LlmProvider;
  llm_api_key: string;
  llm_base_url: string;
  llm_model: string;
  director_review_enabled: boolean;
  discord_webhook_url: string;
  flowtube_public_url: string;
  director_last_review_at: string;
  director_last_attempt_at: string;
  xtream_username: string;
  xtream_password: string;
  overnight_scout_last_run_at: string;
  sonarr_url: string;
  sonarr_api_key: string;
  sonarr_allowed_indexer_ids: string;
  sonarr_quality_profile_id: number;
  radarr_url: string;
  radarr_api_key: string;
  radarr_allowed_indexer_ids: string;
  radarr_quality_profile_id: number;
  copyarr_url: string;
  acq_enabled: boolean;
  acq_auto_download: boolean;
  acq_max_active_seasons: number;
  acq_max_weekly_movies: number;
  acq_max_budget_gb: number;
  acq_stall_timeout_hours: number;
  acq_min_seeders: number;
  acq_last_scout_at: string;
}

export const DEFAULT_SETTINGS: AppSettings = {
  maintenance_enabled: true,
  maintenance_start: '04:00',
  maintenance_end: '05:00',
  vote_bouncer_min_ratio: 0.75,
  vote_bouncer_action: 'graveyard',
  graveyard_start_hour: '01:00',
  jellyfin_url: '',
  jellyfin_api_key: '',
  plex_url: '',
  plex_token: '',
  hw_accel: 'auto',
  yt_stream_quality: '720p',
  subtitles_enabled: false,
  subtitles_language: 'eng,dan',
  subtitles_youtube_mode: 'auto',
  llm_provider: 'disabled',
  llm_api_key: '',
  llm_base_url: '',
  llm_model: '',
  director_review_enabled: false,
  discord_webhook_url: '',
  flowtube_public_url: '',
  director_last_review_at: '',
  director_last_attempt_at: '',
  xtream_username: 'flowtube',
  xtream_password: 'flowtube',
  overnight_scout_last_run_at: '',
  sonarr_url: '',
  sonarr_api_key: '',
  sonarr_allowed_indexer_ids: '',
  sonarr_quality_profile_id: 0,
  radarr_url: '',
  radarr_api_key: '',
  radarr_allowed_indexer_ids: '',
  radarr_quality_profile_id: 0,
  copyarr_url: '',
  acq_enabled: false,
  acq_auto_download: false,
  acq_max_active_seasons: 4,
  acq_max_weekly_movies: 3,
  acq_max_budget_gb: 200,
  acq_stall_timeout_hours: 48,
  acq_min_seeders: 3,
  acq_last_scout_at: '',
};

export function getSettings(db: DB): AppSettings {
  const rows = db.prepare('SELECT key, value FROM settings').all() as Array<{ key: string; value: string }>;
  const map = new Map(rows.map((r) => [r.key, r.value]));

  const actionRaw = map.get('vote_bouncer_action') ?? DEFAULT_SETTINGS.vote_bouncer_action;
  const action: VoteBouncerAction =
    actionRaw === 'block' || actionRaw === 'graveyard' || actionRaw === 'allow'
      ? actionRaw
      : 'graveyard';

  const hwRaw = map.get('hw_accel') ?? DEFAULT_SETTINGS.hw_accel;
  const hwAccel: HwAccelMode =
    hwRaw === 'auto' || hwRaw === 'nvenc' || hwRaw === 'vaapi' || hwRaw === 'cpu'
      ? hwRaw
      : 'auto';

  const qualityRaw = map.get('yt_stream_quality') ?? DEFAULT_SETTINGS.yt_stream_quality;
  const ytStreamQuality: StreamQuality =
    qualityRaw === '480p' ||
    qualityRaw === '720p' ||
    qualityRaw === '1080p' ||
    qualityRaw === '1440p' ||
    qualityRaw === '4k'
      ? qualityRaw
      : '720p';

  const subLangRaw = map.get('subtitles_language') ?? DEFAULT_SETTINGS.subtitles_language;
  const subtitlesLanguage: SubtitleLanguagePref =
    subLangRaw === 'eng,dan' ||
    subLangRaw === 'eng' ||
    subLangRaw === 'dan,eng' ||
    subLangRaw === 'dan'
      ? subLangRaw
      : 'eng,dan';

  const subYtRaw = map.get('subtitles_youtube_mode') ?? DEFAULT_SETTINGS.subtitles_youtube_mode;
  const subtitlesYoutubeMode: YoutubeSubtitleMode =
    subYtRaw === 'auto' || subYtRaw === 'manual' || subYtRaw === 'off' ? subYtRaw : 'auto';

  const dbProvider = map.get('llm_provider');
  const llmProvRaw =
    dbProvider && dbProvider !== 'disabled'
      ? dbProvider
      : process.env.LLM_PROVIDER || dbProvider || DEFAULT_SETTINGS.llm_provider;
  const llmProvider: LlmProvider =
    llmProvRaw === 'openai' ||
    llmProvRaw === 'anthropic' ||
    llmProvRaw === 'gemini' ||
    llmProvRaw === 'paseo' ||
    llmProvRaw === 'disabled'
      ? llmProvRaw
      : 'disabled';

  const providerEnvKey =
    llmProvider === 'openai'
      ? process.env.OPENAI_API_KEY
      : llmProvider === 'anthropic'
        ? process.env.ANTHROPIC_API_KEY
        : llmProvider === 'gemini'
          ? process.env.GEMINI_API_KEY
          : llmProvider === 'paseo'
            ? process.env.PASEO_PASSWORD
            : undefined;
  const envApiKey = process.env.LLM_API_KEY || providerEnvKey || '';

  return {
    maintenance_enabled: (map.get('maintenance_enabled') ?? 'true') === 'true',
    maintenance_start: map.get('maintenance_start') ?? DEFAULT_SETTINGS.maintenance_start,
    maintenance_end: map.get('maintenance_end') ?? DEFAULT_SETTINGS.maintenance_end,
    vote_bouncer_min_ratio: Number(map.get('vote_bouncer_min_ratio') ?? DEFAULT_SETTINGS.vote_bouncer_min_ratio),
    vote_bouncer_action: action,
    graveyard_start_hour: map.get('graveyard_start_hour') ?? DEFAULT_SETTINGS.graveyard_start_hour,
    jellyfin_url: (map.get('jellyfin_url') ?? '').replace(/\/+$/, ''),
    jellyfin_api_key: map.get('jellyfin_api_key') ?? '',
    plex_url: (map.get('plex_url') ?? '').replace(/\/+$/, ''),
    plex_token: map.get('plex_token') ?? '',
    hw_accel: hwAccel,
    yt_stream_quality: ytStreamQuality,
    subtitles_enabled: (map.get('subtitles_enabled') ?? 'false') === 'true',
    subtitles_language: subtitlesLanguage,
    subtitles_youtube_mode: subtitlesYoutubeMode,
    llm_provider: llmProvider,
    llm_api_key: map.get('llm_api_key') || envApiKey,
    llm_base_url: (
      map.get('llm_base_url') ||
      (llmProvider === 'paseo' ? process.env.PASEO_HOST || process.env.LLM_BASE_URL : process.env.LLM_BASE_URL) ||
      ''
    ).replace(/\/+$/, ''),
    llm_model: map.get('llm_model') || process.env.LLM_MODEL || '',
    director_review_enabled: (map.get('director_review_enabled') ?? 'false') === 'true',
    discord_webhook_url: (map.get('discord_webhook_url') || process.env.DISCORD_WEBHOOK_URL || '').trim(),
    flowtube_public_url: (
      map.get('flowtube_public_url') ||
      process.env.FLOWTUBE_PUBLIC_URL ||
      process.env.HOST_URL ||
      ''
    )
      .trim()
      .replace(/\/+$/, ''),
    director_last_review_at: map.get('director_last_review_at') ?? '',
    director_last_attempt_at: map.get('director_last_attempt_at') ?? '',
    xtream_username: map.has('xtream_username')
      ? (map.get('xtream_username') ?? '')
      : process.env.XTREAM_USERNAME ?? DEFAULT_SETTINGS.xtream_username,
    xtream_password: map.has('xtream_password')
      ? (map.get('xtream_password') ?? '')
      : process.env.XTREAM_PASSWORD ?? DEFAULT_SETTINGS.xtream_password,
    overnight_scout_last_run_at: map.get('overnight_scout_last_run_at') ?? '',
    sonarr_url: (map.get('sonarr_url') || process.env.SONARR_URL || '').trim().replace(/\/+$/, ''),
    sonarr_api_key: (map.get('sonarr_api_key') || process.env.SONARR_API_KEY || '').trim(),
    sonarr_allowed_indexer_ids: (map.get('sonarr_allowed_indexer_ids') ?? '').trim(),
    sonarr_quality_profile_id: Math.max(
      0,
      Number(map.get('sonarr_quality_profile_id') ?? 0) || 0,
    ),
    radarr_url: (map.get('radarr_url') || process.env.RADARR_URL || '').trim().replace(/\/+$/, ''),
    radarr_api_key: (map.get('radarr_api_key') || process.env.RADARR_API_KEY || '').trim(),
    radarr_allowed_indexer_ids: (map.get('radarr_allowed_indexer_ids') ?? '').trim(),
    radarr_quality_profile_id: Math.max(
      0,
      Number(map.get('radarr_quality_profile_id') ?? 0) || 0,
    ),
    copyarr_url: (map.get('copyarr_url') || process.env.COPYARR_URL || '').trim().replace(/\/+$/, ''),
    acq_enabled: (map.get('acq_enabled') ?? 'false') === 'true',
    acq_auto_download: (map.get('acq_auto_download') ?? 'false') === 'true',
    acq_max_active_seasons: Math.max(
      1,
      Number(map.get('acq_max_active_seasons') ?? DEFAULT_SETTINGS.acq_max_active_seasons) || 4,
    ),
    acq_max_weekly_movies: Math.max(
      1,
      Number(map.get('acq_max_weekly_movies') ?? DEFAULT_SETTINGS.acq_max_weekly_movies) || 3,
    ),
    acq_max_budget_gb: Math.max(
      10,
      Number(map.get('acq_max_budget_gb') ?? DEFAULT_SETTINGS.acq_max_budget_gb) || 200,
    ),
    acq_stall_timeout_hours: Math.max(
      1,
      Number(map.get('acq_stall_timeout_hours') ?? DEFAULT_SETTINGS.acq_stall_timeout_hours) || 48,
    ),
    acq_min_seeders: Math.max(
      1,
      Number(map.get('acq_min_seeders') ?? DEFAULT_SETTINGS.acq_min_seeders) || 3,
    ),
    acq_last_scout_at: map.get('acq_last_scout_at') ?? '',
  };
}

export function updateSettings(db: DB, patch: Partial<AppSettings>): AppSettings {
  const before = getSettings(db);
  const upsert = db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
  );

  const effectivePatch: Partial<AppSettings> = { ...patch };
  // When enabling 14-day Director reviews for the first time, seed director_last_review_at
  // so the hourly scheduler doesn't immediately fire an empty 0-minute memo.
  if (
    effectivePatch.director_review_enabled === true &&
    !before.director_review_enabled &&
    !before.director_last_review_at &&
    effectivePatch.director_last_review_at === undefined
  ) {
    effectivePatch.director_last_review_at = new Date().toISOString();
  }

  const tx = db.transaction((p: Partial<AppSettings>) => {
    for (const [k, v] of Object.entries(p)) {
      if (v === undefined) continue;
      if (!(k in DEFAULT_SETTINGS)) continue;
      const strVal = typeof v === 'boolean' ? String(v) : String(v);
      const normalized =
        k === 'jellyfin_url' ||
        k === 'plex_url' ||
        k === 'llm_base_url' ||
        k === 'flowtube_public_url' ||
        k === 'sonarr_url' ||
        k === 'radarr_url' ||
        k === 'copyarr_url'
          ? strVal.trim().replace(/\/+$/, '')
          : k === 'discord_webhook_url'
            ? strVal.trim()
            : strVal;
      upsert.run(k, normalized);
    }
  });
  tx(effectivePatch);
  return getSettings(db);
}
