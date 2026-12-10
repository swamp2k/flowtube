import type { DB } from '../db/index.js';

export type VoteBouncerAction = 'block' | 'graveyard' | 'allow';
export type HwAccelMode = 'auto' | 'nvenc' | 'vaapi' | 'cpu';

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
  };
}

export function updateSettings(db: DB, patch: Partial<AppSettings>): AppSettings {
  const upsert = db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
  );

  const tx = db.transaction((p: Partial<AppSettings>) => {
    for (const [k, v] of Object.entries(p)) {
      if (v === undefined) continue;
      if (!(k in DEFAULT_SETTINGS)) continue;
      const strVal = typeof v === 'boolean' ? String(v) : String(v);
      const normalized = k === 'jellyfin_url' || k === 'plex_url' ? strVal.replace(/\/+$/, '') : strVal;
      upsert.run(k, normalized);
    }
  });
  tx(patch);
  return getSettings(db);
}
