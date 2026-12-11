import path from 'node:path';

export interface AppConfig {
  port: number;
  host: string;
  dbPath: string;
  cacheDir: string;
  hostUrl: string;
  pollIntervalMinutes: number;
  scheduleHorizonHours: number;
  tunerCount: number;
}

export function loadConfig(): AppConfig {
  return {
    port: Number(process.env.PORT || 8484),
    host: process.env.HOST || '0.0.0.0',
    dbPath: process.env.DB_PATH || path.resolve(process.cwd(), 'data/flowtube.db'),
    cacheDir: process.env.CACHE_DIR || '/tmp/flowtube-cache',
    hostUrl: (process.env.HOST_URL || '').replace(/\/+$/, ''),
    pollIntervalMinutes: Number(process.env.POLL_INTERVAL_MINUTES || 60),
    scheduleHorizonHours: Number(process.env.SCHEDULE_HORIZON_HOURS || 26),
    tunerCount: Number(process.env.TUNER_COUNT || 16),
  };
}
