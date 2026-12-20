import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/index.js';
import { updateSettings } from '../src/services/settings.js';
import { isLikelyPrivateIndexer } from '../src/services/arrClients.js';
import {
  addManualAcquisitionPlan,
  advanceAcquisitionsPipeline,
  computeAcquisitionsBudget,
  grabPlannedAcquisition,
  previewPublicReleaseForAcquisition,
} from '../src/services/acquisitions.js';

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Phase 2: Director Acquisitions Desk (Sonarr + Radarr + Copyarr -> Plex)', () => {
  it('flags known private trackers and leaves public indexers unmarked', () => {
    expect(isLikelyPrivateIndexer('Superbits (Prowlarr)')).toBe(true);
    expect(isLikelyPrivateIndexer('IPTorrents (Prowlarr)')).toBe(true);
    expect(isLikelyPrivateIndexer('The Pirate Bay (Prowlarr)')).toBe(false);
    expect(isLikelyPrivateIndexer('Bangumi Moe (Prowlarr)')).toBe(false);
  });

  it('enforces unmonitored add, fail-closed public-indexer whitelist, and complete-season-only grabs', async () => {
    const db = openDatabase(':memory:');
    const chInfo = db
      .prepare(
        `INSERT INTO tv_channels (channel_number, name, channel_mode, channel_mode_config, enabled)
         VALUES (44, 'Sci-Fi & Crime TV', 'plex_247', '{"library_id":"2","genre":"Sci-Fi & Fantasy","media_type":"episode"}', 1)`,
      )
      .run();
    const channelId = Number(chInfo.lastInsertRowid);

    updateSettings(db, {
      sonarr_url: 'http://sonarr.local:8989',
      sonarr_api_key: 'sonarr-secret',
      sonarr_allowed_indexer_ids: '', // Start empty -> MUST fail closed!
      copyarr_url: 'http://copyarr.local:8686',
      plex_url: 'http://plex.local:32400',
      plex_token: 'plex-secret',
      acq_auto_download: false, // Paused / Dry-Run Safe
      acq_max_active_seasons: 4,
      acq_max_weekly_movies: 3,
      acq_max_budget_gb: 200,
      acq_stall_timeout_hours: 48,
      acq_min_seeders: 3,
    });

    const postedSeriesPayloads: Array<Record<string, unknown>> = [];
    const grabbedReleases: Array<{ guid: string; indexerId: number }> = [];
    let sonarrSeriesAdded = false;
    let sonarrSeason1Imported = false;
    let plexIndexed = false;
    let copyarrState: 'running' | 'done' = 'running';

    const supernaturalLookup = {
      title: 'Supernatural',
      year: 2005,
      tvdbId: 78901,
      seasons: [
        { seasonNumber: 0, monitored: false, statistics: { totalEpisodeCount: 5 } },
        ...Array.from({ length: 15 }, (_, idx) => ({
          seasonNumber: idx + 1,
          monitored: true,
          statistics: { totalEpisodeCount: 22, episodeCount: 22, episodeFileCount: 0 },
        })),
      ],
    };

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';

      if (url.includes('/api/v3/series/lookup')) {
        return jsonRes([supernaturalLookup]);
      }
      if (url.endsWith('/api/v3/series') && method === 'GET') {
        if (!sonarrSeriesAdded) return jsonRes([]);
        return jsonRes([
          {
            ...supernaturalLookup,
            id: 77,
            monitored: false,
            seasons: supernaturalLookup.seasons.map((s) =>
              s.seasonNumber === 1
                ? {
                    ...s,
                    monitored: false,
                    statistics: {
                      totalEpisodeCount: 22,
                      episodeCount: 22,
                      episodeFileCount: sonarrSeason1Imported ? 22 : 0,
                      sizeOnDisk: sonarrSeason1Imported ? 18 * 1024 * 1024 * 1024 : 0,
                    },
                  }
                : { ...s, monitored: false },
            ),
          },
        ]);
      }
      if (url.endsWith('/api/v3/series/77') && method === 'GET') {
        return jsonRes({
          ...supernaturalLookup,
          id: 77,
          monitored: false,
          seasons: supernaturalLookup.seasons.map((s) =>
            s.seasonNumber === 1
              ? {
                  ...s,
                  monitored: false,
                  statistics: {
                    totalEpisodeCount: 22,
                    episodeCount: 22,
                    episodeFileCount: sonarrSeason1Imported ? 22 : 0,
                    sizeOnDisk: sonarrSeason1Imported ? 18 * 1024 * 1024 * 1024 : 0,
                  },
                }
              : { ...s, monitored: false },
          ),
        });
      }
      if (url.endsWith('/api/v3/tag')) {
        if (method === 'GET') return jsonRes([]);
        return jsonRes({ id: 99, label: 'flowtube-director' });
      }
      if (url.endsWith('/api/v3/rootfolder')) {
        return jsonRes([{ id: 6, path: '/tv' }]);
      }
      if (url.endsWith('/api/v3/qualityprofile')) {
        return jsonRes([
          { id: 3, name: 'HD-720p' },
          { id: 6, name: 'HD - 720p/1080p' },
        ]);
      }
      if (url.endsWith('/api/v3/series') && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        postedSeriesPayloads.push(body);
        sonarrSeriesAdded = true;
        return jsonRes({ ...body, id: 77 });
      }
      if (url.includes('/api/v3/episode?seriesId=')) {
        return jsonRes([{ id: 1, seasonNumber: 1, episodeNumber: 1 }]);
      }
      if (url.includes('/api/v3/release?seriesId=77&seasonNumber=1')) {
        return jsonRes([
          // Private trackers with huge seeders — MUST BE BLOCKED!
          {
            guid: 'priv-superbits-s01',
            title: 'Supernatural.S01.1080p.BluRay-SB',
            indexerId: 11,
            indexer: 'Superbits (Prowlarr)',
            size: 20 * 1024 * 1024 * 1024,
            seeders: 150,
            fullSeason: true,
            rejected: true,
            rejections: ['Episode is not monitored'],
          },
          {
            guid: 'priv-ipt-s01',
            title: 'Supernatural.S01.1080p.BluRay-IPT',
            indexerId: 9,
            indexer: 'IPTorrents (Prowlarr)',
            size: 19 * 1024 * 1024 * 1024,
            seeders: 200,
            fullSeason: true,
            rejected: true,
            rejections: ['Episode is not monitored'],
          },
          // Public tracker single episode (incomplete season!) — should lose to full season pack
          {
            guid: 'pub-tpb-e01',
            title: 'Supernatural.S01E01.1080p.WEB',
            indexerId: 12,
            indexer: 'The Pirate Bay (Prowlarr)',
            size: 1 * 1024 * 1024 * 1024,
            seeders: 90,
            fullSeason: false,
            episodeNumbers: [1],
            rejected: true,
            rejections: ['Episode is not monitored'],
          },
          // Public tracker complete Season 1 Pack — MUST BE CHOSEN!
          {
            guid: 'pub-tpb-s01-pack',
            title: 'Supernatural.S01.COMPLETE.1080p.BluRay.x264',
            indexerId: 12,
            indexer: 'The Pirate Bay (Prowlarr)',
            size: 18 * 1024 * 1024 * 1024,
            seeders: 42,
            fullSeason: true,
            rejected: true,
            rejections: ['Episode is not monitored'],
          },
        ]);
      }
      if (url.endsWith('/api/v3/release') && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { guid: string; indexerId: number };
        grabbedReleases.push(body);
        return jsonRes({ ok: true });
      }
      if (url.includes('/api/v3/queue')) {
        return jsonRes({ records: [] });
      }
      if (url.includes('copyarr.local:8686/api/jobs')) {
        return jsonRes([
          {
            id: 501,
            rel_root: 'Supernatural.S01.COMPLETE.1080p.BluRay.x264/Supernatural.S01E01.mkv',
            display_name: 'Supernatural.S01E01.mkv',
            state: copyarrState,
            completed_at: copyarrState === 'done' ? '2026-12-20T01:00:00Z' : undefined,
          },
        ]);
      }
      if (url.includes('plex.local:32400/library/sections') && !url.includes('/all')) {
        return jsonRes({
          MediaContainer: { Directory: [{ key: '2', title: 'TV Shows', type: 'show' }] },
        });
      }
      if (url.includes('plex.local:32400/library/sections/2/all')) {
        if (!plexIndexed) return jsonRes({ MediaContainer: { Metadata: [] } });
        return jsonRes({
          MediaContainer: {
            Metadata: [
              {
                ratingKey: '9001',
                type: 'show',
                title: 'Supernatural',
                leafCount: 22,
                duration: 2520000,
              },
            ],
          },
        });
      }
      return jsonRes({});
    };

    // 1. Plan Supernatural Season 1 (not all 15 seasons!)
    const planned = await addManualAcquisitionPlan(
      db,
      { mediaKind: 'tv_season', query: 'Supernatural', seasonNumber: 1, channelId },
      mockFetch,
    );
    expect(planned.ok).toBe(true);
    expect(planned.acquisition?.season_number).toBe(1);
    expect(planned.acquisition?.episode_count).toBe(22);
    expect(planned.acquisition?.status).toBe('planned');
    const acqId = planned.acquisition!.id;

    // 2. While `acq_auto_download = false`, pipeline tick NEVER dispatches downloads
    const safeTick = await advanceAcquisitionsPipeline(db, { fetchFn: mockFetch });
    expect(safeTick.dispatched).toBe(0);
    expect(grabbedReleases).toHaveLength(0);

    // 3. Fail-closed check: empty `sonarr_allowed_indexer_ids` refuses to search/grab
    const blockedPreview = await previewPublicReleaseForAcquisition(db, acqId, mockFetch);
    expect(blockedPreview.ok).toBe(false);
    expect(blockedPreview.error).toContain('Allowed Public Indexer');

    // 4. Whitelist ONLY public indexer #12 (The Pirate Bay) + select HD-720p (id:3) and run Dry-Run Public Search
    updateSettings(db, { sonarr_allowed_indexer_ids: '12', sonarr_quality_profile_id: 3 });
    const preview = await previewPublicReleaseForAcquisition(db, acqId, mockFetch);
    expect(preview.ok).toBe(true);
    expect(preview.mode).toBe('season_pack');
    expect(preview.blockedPrivateCount).toBe(2); // Superbits + IPTorrents blocked!
    expect(preview.acquisition?.indexer_name).toBe('The Pirate Bay (Prowlarr)');
    expect(preview.acquisition?.release_title).toBe('Supernatural.S01.COMPLETE.1080p.BluRay.x264');
    expect(grabbedReleases).toHaveLength(0); // Still 0 downloads in preview!

    // Verify Sonarr add payload used the explicit Quality Profile (id: 3) and was strictly UNMONITORED
    expect(postedSeriesPayloads).toHaveLength(1);
    expect(postedSeriesPayloads[0].qualityProfileId).toBe(3);
    expect(postedSeriesPayloads[0].monitored).toBe(false);
    expect((postedSeriesPayloads[0].addOptions as Record<string, unknown>).searchForMissingEpisodes).toBe(
      false,
    );
    const postedSeasons = postedSeriesPayloads[0].seasons as Array<{ monitored: boolean }>;
    expect(postedSeasons.every((s) => s.monitored === false)).toBe(true);

    // 5. Explicit grab dispatches ONLY public indexer #12
    const grab = await grabPlannedAcquisition(db, acqId, mockFetch);
    expect(grab.ok).toBe(true);
    expect(grabbedReleases).toEqual([{ guid: 'pub-tpb-s01-pack', indexerId: 12 }]);
    expect(computeAcquisitionsBudget(db).activeSeasons).toBe(1);

    // 6. Copyarr running -> status transitions to `transferring`
    await advanceAcquisitionsPipeline(db, { fetchFn: mockFetch });
    const mid = db.prepare('SELECT status, copyarr_job_state FROM acquisitions WHERE id = ?').get(acqId) as {
      status: string;
      copyarr_job_state: string;
    };
    expect(mid.status).toBe('transferring');
    expect(mid.copyarr_job_state).toBe('running');

    // 7. Copyarr done + Sonarr imported + Plex indexed -> status transitions to `ready`!
    copyarrState = 'done';
    sonarrSeason1Imported = true;
    plexIndexed = true;
    const readyTick = await advanceAcquisitionsPipeline(db, { fetchFn: mockFetch });
    expect(readyTick.promotedReady).toBe(1);

    const readyRow = db.prepare('SELECT * FROM acquisitions WHERE id = ?').get(acqId) as {
      status: string;
      plex_rating_key: string;
      episode_file_count: number;
    };
    expect(readyRow.status).toBe('ready');
    expect(readyRow.plex_rating_key).toBe('9001');
    expect(readyRow.episode_file_count).toBe(22);

    // 8. 75% Season-1 aired lookahead -> automatically queues Season 2 as `planned`!
    const pastTime = new Date(Date.now() - 3600_000).toISOString();
    const insSlot = db.prepare(
      `INSERT INTO schedule_slots (tv_channel_id, item_type, external_id, title, start_time, end_time, duration_sec)
       VALUES (?, 'plex_movie', ?, ?, ?, ?, 2500)`,
    );
    for (let ep = 1; ep <= 17; ep++) {
      insSlot.run(
        channelId,
        `ep-${ep}`,
        `Supernatural S01E${String(ep).padStart(2, '0')} — Episode ${ep}`,
        pastTime,
        pastTime,
      );
    }

    const lookaheadTick = await advanceAcquisitionsPipeline(db, { fetchFn: mockFetch });
    expect(lookaheadTick.nextSeasonsPlanned).toBe(1);
    const season2 = db
      .prepare('SELECT * FROM acquisitions WHERE external_id = 78901 AND season_number = 2')
      .get() as { status: string; season_number: number } | undefined;
    expect(season2?.season_number).toBe(2);
    expect(season2?.status).toBe('planned');
  });

  it('rejects partial single-episode public releases when a complete season is unavailable', async () => {
    const db = openDatabase(':memory:');
    updateSettings(db, {
      sonarr_url: 'http://sonarr.local:8989',
      sonarr_api_key: 'sonarr-secret',
      sonarr_allowed_indexer_ids: '12',
    });

    db.prepare(
      `INSERT INTO acquisitions (media_kind, title, external_id, season_number, arr_item_id, status, episode_count)
       VALUES ('tv_season', 'Firefly', 78874, 1, 55, 'planned', 14)`,
    ).run();
    const row = db.prepare('SELECT id FROM acquisitions LIMIT 1').get() as { id: number };

    const partialFetch: typeof fetch = async () =>
      jsonRes([
        {
          guid: 'only-ep-1',
          title: 'Firefly.S01E01.1080p.WEB',
          indexerId: 12,
          indexer: 'The Pirate Bay',
          size: 900 * 1024 * 1024,
          seeders: 15,
          fullSeason: false,
          episodeNumbers: [1, 2],
        },
      ]);

    const res = await previewPublicReleaseForAcquisition(db, row.id, partialFetch);
    expect(res.ok).toBe(false);
    expect(res.error).toContain('No complete Season 1 pack');
  });
});
