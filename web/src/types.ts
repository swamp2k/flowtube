export type VoteBouncerAction = 'block' | 'graveyard' | 'allow';
export type HwAccelMode = 'auto' | 'nvenc' | 'vaapi' | 'cpu';
export type StreamQuality = '480p' | '720p' | '1080p' | '1440p' | '4k';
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
