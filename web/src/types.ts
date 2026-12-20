export type VoteBouncerAction = 'block' | 'graveyard' | 'allow';
export type HwAccelMode = 'auto' | 'nvenc' | 'vaapi' | 'cpu';
export type StreamQuality = '480p' | '720p' | '1080p' | '1440p' | '4k';
export type SubtitleLanguagePref = 'eng,dan' | 'eng' | 'dan,eng' | 'dan';
export type YoutubeSubtitleMode = 'auto' | 'manual' | 'off';
export type LlmProvider = 'disabled' | 'openai' | 'anthropic' | 'gemini' | 'paseo';
export type ChannelMode = 'youtube' | 'plex_247' | 'jellyfin_247' | 'youtube_live';
export type YoutubeSourceType = 'channel' | 'playlist';
export type PollPriority = 'normal' | 'hourly';
export type ChannelTempo = 'evergreen' | 'news_desk';
export type ScoutRecency = 'auto' | 'hour' | 'today' | 'week' | 'month' | 'any';
export type PostPrimeSource =
  | 'off'
  | 'library_genre'
  | 'playlist'
  | 'plex_library_genre'
  | 'plex_playlist'
  | 'yt_longform';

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
  xtream_username: string;
  xtream_password: string;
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

export interface YoutubeSource {
  id: number;
  yt_channel_id: string;
  name: string;
  rss_url: string;
  source_type?: YoutubeSourceType;
  poll_priority?: PollPriority;
  last_polled_at: string | null;
  enabled: number;
  video_count?: number;
  blocked_count?: number;
  graveyard_count?: number;
}

export interface YoutubeChannelSearchResult {
  ytChannelId: string;
  name: string;
  handle: string | null;
  subscribers: string | null;
  thumbnailUrl: string | null;
  description: string;
}

export interface DirectorProposedChannel {
  channel_number: number;
  name: string;
  vibe: string;
  rewrite_titles: boolean;
  loop_pool: boolean;
  repeat_cooldown_hours: number;
  broadcast_start_hour: string | null;
  broadcast_end_hour: string | null;
  source_ids: number[];
  rationale: string;
  show_bible?: string | null;
  channel_tempo?: ChannelTempo;
  max_video_age_hours?: number | null;
  expires_at?: string | null;
  scout_topic?: string | null;
  overnight_scout_enabled?: boolean;
}

export interface ScoutedSourceSample {
  yt_video_id: string;
  title: string;
  decision: 'allow' | 'reject';
  reason: string | null;
}

export interface ScoutedProposedSource {
  yt_channel_id: string;
  channel_id: string;
  name: string;
  rss_url: string;
  source_type: YoutubeSourceType;
  playlist_id: string | null;
  playlist_title: string | null;
  rationale: string;
  selected: boolean;
  sample_titles: ScoutedSourceSample[];
}

export interface ScoutedChannelProposal {
  target_channel_id?: number | null;
  channel_number: number;
  name: string;
  vibe: string;
  channel_tempo: ChannelTempo;
  show_bible: string;
  max_video_age_hours: number | null;
  expires_at: string | null;
  scout_topic: string;
  overnight_scout_enabled: boolean;
  rewrite_titles: boolean;
  loop_pool: boolean;
  repeat_cooldown_hours: number;
  broadcast_start_hour: string | null;
  broadcast_end_hour: string | null;
  sources: ScoutedProposedSource[];
}

export interface ScoutDraftPayload {
  director_memo: string;
  channel: ScoutedChannelProposal;
}

export type ScoutJobStatus = 'queued' | 'planning' | 'crawling' | 'curating' | 'completed' | 'failed';

export interface ScoutJobState {
  jobId: string;
  topic: string;
  tempoHint: 'auto' | 'evergreen' | 'news_desk';
  status: ScoutJobStatus;
  step: string;
  progressPct: number;
  draftId: number | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DirectorDraft {
  id: number;
  kind: 'initial_lineup' | 'ratings_review' | 'scout_channel';
  status: 'pending' | 'applied' | 'discarded';
  director_memo: string;
  channels: DirectorProposedChannel[];
  scout?: ScoutDraftPayload;
  created_at: string;
  applied_at: string | null;
}

export interface RatingsReviewResponse {
  ok: true;
  memo: string;
  draft: DirectorDraft | null;
  reviewUrl: string;
  webhookSent: boolean;
  webhookStatus?: number;
  webhookError?: string;
}

export interface Daypart {
  id: number;
  tv_channel_id: number;
  name: string;
  start_time: string;
  end_time: string;
  min_duration_sec: number;
  max_duration_sec: number;
  min_vote_ratio: number;
}

export interface TvChannel {
  id: number;
  channel_number: number;
  name: string;
  logo_url: string | null;
  channel_mode?: ChannelMode;
  channel_mode_config?: string;
  post_prime_source: PostPrimeSource;
  post_prime_config: string;
  post_prime_start: string;
  allow_movie_overrun: number;
  enabled: number;
  rewrite_titles: number;
  loop_pool: number;
  repeat_cooldown_hours: number;
  broadcast_start_hour: string | null;
  broadcast_end_hour: string | null;
  show_bible?: string | null;
  channel_tempo?: ChannelTempo;
  max_video_age_hours?: number | null;
  expires_at?: string | null;
  scout_topic?: string | null;
  overnight_scout_enabled?: number;
  overnight_scout_auto_apply?: number;
  scout_recency?: ScoutRecency;
  sourceIds: number[];
  dayparts: Daypart[];
}

export interface ScheduleSlot {
  id: number;
  tv_channel_id: number;
  item_type: 'youtube' | 'youtube_live' | 'jellyfin_movie' | 'plex_movie' | 'maintenance';
  external_id: string;
  title: string;
  description: string | null;
  thumbnail_url: string | null;
  start_time: string;
  end_time: string;
  duration_sec: number;
  creatorName?: string | null;
  sourceId?: number | null;
}

export interface EpgGuideChannel {
  channel: TvChannel;
  logoUrl: string;
  streamUrl: string;
  currentSlot: ScheduleSlot | null;
  nextSlot: ScheduleSlot | null;
  upcomingSlots: ScheduleSlot[];
}

export interface EpgGuideResponse {
  now: string;
  channels: EpgGuideChannel[];
}

export interface StatusResponse {
  now: string;
  hardware?: {
    configured: HwAccelMode;
    active: 'nvenc' | 'vaapi' | 'cpu';
    capabilities: {
      nvenc: boolean;
      vaapi: boolean;
      gpuName: string | null;
    };
  };
  stats: {
    totalChannels: number;
    totalSources: number;
    totalVideos: number;
    graveyardVideos: number;
    blockedVideos: number;
    activeViewers: number;
  };
  channels: Array<{
    channel: TvChannel;
    viewers: number;
    sourceCount: number;
    currentSlot: ScheduleSlot | null;
    nextSlot: ScheduleSlot | null;
  }>;
}

export type AcquisitionMediaKind = 'tv_season' | 'movie';
export type AcquisitionStatus =
  | 'planned'
  | 'searching'
  | 'downloading'
  | 'transferring'
  | 'indexing'
  | 'ready'
  | 'stalled'
  | 'cancelled';

export interface AcquisitionItem {
  id: number;
  media_kind: AcquisitionMediaKind;
  tv_channel_id: number | null;
  channel_name?: string | null;
  channel_number?: number | null;
  title: string;
  year: number | null;
  external_id: number;
  season_number: number;
  arr_item_id: number | null;
  status: AcquisitionStatus;
  indexer_id: number | null;
  indexer_name: string | null;
  release_guid: string | null;
  release_title: string | null;
  seeders: number | null;
  size_bytes: number;
  episode_count: number;
  episode_file_count: number;
  copyarr_job_state: string | null;
  plex_rating_key: string | null;
  rationale: string | null;
  last_error: string | null;
  requested_at: string;
  grabbed_at: string | null;
  copyarr_done_at: string | null;
  ready_at: string | null;
  updated_at: string;
}

export interface ArrIndexerInfo {
  id: number;
  name: string;
  protocol: string;
  priority: number;
  enableRss: boolean;
  enableAutomaticSearch: boolean;
  enableInteractiveSearch: boolean;
  likelyPrivate: boolean;
}

export interface ArrQualityProfileInfo {
  id: number;
  name: string;
}

export interface AcquisitionsOverviewResponse {
  settings: {
    acq_enabled: boolean;
    acq_auto_download: boolean;
    acq_max_active_seasons: number;
    acq_max_weekly_movies: number;
    acq_max_budget_gb: number;
    acq_stall_timeout_hours: number;
    acq_min_seeders: number;
    acq_last_scout_at: string;
    sonarrConfigured: boolean;
    radarrConfigured: boolean;
    copyarrConfigured: boolean;
    sonarrAllowedIndexerIds: number[];
    radarrAllowedIndexerIds: number[];
    sonarrQualityProfileId: number;
    radarrQualityProfileId: number;
  };
  budget: {
    activeSeasons: number;
    maxActiveSeasons: number;
    moviesThisWeek: number;
    maxWeeklyMovies: number;
    usedBytes: number;
    usedGb: number;
    maxBudgetGb: number;
    remainingBytes: number;
  };
  copyarr: {
    reachable: boolean;
    queueJobs: number;
    doneJobs: number;
    scanning: boolean;
  };
  items: AcquisitionItem[];
}
