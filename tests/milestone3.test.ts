import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import { openDatabase, type TuneEventRow, type YoutubeSourceRow } from '../src/db/index.js';
import { getSettings, updateSettings } from '../src/services/settings.js';
import {
  callLlmJson,
  normalizePaseoHost,
  normalizePaseoWsUrl,
  testPaseoConnection,
  type PaseoClientFactory,
} from '../src/services/llm.js';
import { isYoutubeShort, updateSourceHygieneMetrics } from '../src/services/youtube.js';
import { StreamManager } from '../src/services/streamer.js';
import {
  applyDirectorDraft,
  discardDirectorDraft,
  enrichSubscriptions,
  listDirectorDrafts,
  proposeInitialLineup,
  sanitizeChannels,
} from '../src/services/director.js';
import { buildServer } from '../src/index.js';

describe('Part A: Milestone 1 & 2 Review Fixes', () => {
  it('short-circuits isYoutubeShort for durationSec > 180 without making HTTP HEAD calls', async () => {
    let fetchCalls = 0;
    const mockFetch = (async () => {
      fetchCalls++;
      return { ok: true, status: 200 };
    }) as unknown as typeof fetch;

    expect(await isYoutubeShort('longVid01', 600, '', mockFetch)).toBe(false);
    expect(fetchCalls).toBe(0);

    // Videos <= 180s still perform HEAD check
    expect(await isYoutubeShort('shortVid1', 45, '', mockFetch)).toBe(true);
    expect(fetchCalls).toBe(1);
  });

  it('computes source hygiene strictly from playable non-Short videos rows', () => {
    const db = openDatabase(':memory:');
    db.prepare(
      "INSERT INTO youtube_sources (yt_channel_id, name, rss_url) VALUES ('UC_SHORTS_ONLY_00000001', 'ShortsOnly', 'https://example.com/rss')",
    ).run();

    // No playable videos saved (all Shorts rejected) -> uploads_per_month must be 0
    const res = updateSourceHygieneMetrics(db, 1, new Date('2026-12-10T12:00:00Z'));
    expect(res.uploadsPerMonth).toBe(0);
    expect(res.avgDurationSec).toBe(0);
    expect(res.lastUploadAt).toBeNull();

    const src = db.prepare('SELECT * FROM youtube_sources WHERE id = 1').get() as YoutubeSourceRow;
    expect(src.uploads_per_month).toBe(0);
    db.close();
  });

  it('maps LLM_PROVIDER and provider-specific API key env vars cleanly when DB is disabled', () => {
    const db = openDatabase(':memory:');
    const prevProv = process.env.LLM_PROVIDER;
    const prevLlmKey = process.env.LLM_API_KEY;
    const prevOpenAi = process.env.OPENAI_API_KEY;
    const prevAnthropic = process.env.ANTHROPIC_API_KEY;

    try {
      delete process.env.LLM_API_KEY;
      process.env.LLM_PROVIDER = 'anthropic';
      process.env.OPENAI_API_KEY = 'sk-openai-wrong';
      process.env.ANTHROPIC_API_KEY = 'sk-ant-correct';

      const s = getSettings(db);
      expect(s.llm_provider).toBe('anthropic');
      expect(s.llm_api_key).toBe('sk-ant-correct');

      // Explicit non-disabled DB provider wins over env
      updateSettings(db, { llm_provider: 'openai' });
      const s2 = getSettings(db);
      expect(s2.llm_provider).toBe('openai');
      expect(s2.llm_api_key).toBe('sk-openai-wrong');
    } finally {
      if (prevProv === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProv;
      if (prevLlmKey === undefined) delete process.env.LLM_API_KEY;
      else process.env.LLM_API_KEY = prevLlmKey;
      if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenAi;
      if (prevAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevAnthropic;
      db.close();
    }
  });

  it('passes configurable maxTokens to OpenAI, Anthropic, and Gemini requests', async () => {
    const db = openDatabase(':memory:');
    let capturedBody: Record<string, unknown> = {};
    const mockFetch = (async (_url: string, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: '{"ok":true}' } }],
          content: [{ type: 'text', text: '{"ok":true}' }],
          candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }],
        }),
      };
    }) as unknown as typeof fetch;

    updateSettings(db, { llm_provider: 'openai', llm_api_key: 'k' });
    await callLlmJson(db, { systemPrompt: 's', userPrompt: 'u', maxTokens: 8192 }, mockFetch);
    expect(capturedBody.max_tokens).toBe(8192);

    updateSettings(db, { llm_provider: 'anthropic', llm_api_key: 'k' });
    await callLlmJson(db, { systemPrompt: 's', userPrompt: 'u', maxTokens: 6000 }, mockFetch);
    expect(capturedBody.max_tokens).toBe(6000);

    updateSettings(db, { llm_provider: 'gemini', llm_api_key: 'k' });
    await callLlmJson(db, { systemPrompt: 's', userPrompt: 'u', maxTokens: 7000 }, mockFetch);
    expect((capturedBody.generationConfig as { maxOutputTokens?: number }).maxOutputTokens).toBe(7000);

    db.close();
  });

  it('supports paseo subscription-backed LLM provider via silent background agent and cleans up', async () => {
    const db = openDatabase(':memory:');
    updateSettings(db, {
      llm_provider: 'paseo',
      llm_base_url: 'http://192.168.50.50:6767/',
      llm_api_key: 'my-paseo-pass',
      llm_model: 'antigravity/gemini-4-neon',
    });

    expect(normalizePaseoHost('http://192.168.50.50:6767/')).toBe('192.168.50.50:6767');
    expect(normalizePaseoWsUrl('http://192.168.50.50:6767/')).toBe('ws://192.168.50.50:6767/ws');
    expect(normalizePaseoWsUrl('192.168.50.50:6767')).toBe('ws://192.168.50.50:6767/ws');
    expect(normalizePaseoWsUrl('https://paseo.example.com')).toBe('wss://paseo.example.com/ws');
    expect(normalizePaseoWsUrl('wss://paseo.example.com/ws')).toBe('wss://paseo.example.com/ws');

    const createdConfigs: Array<{ url: string; password?: string }> = [];
    const createdAgents: Array<{
      provider: string;
      thinkingOptionId?: string;
      background?: boolean;
      title?: string;
    }> = [];
    let agentArchived = false;
    let archivedWorkspaceId = '';
    let closeCount = 0;

    const mockFactory: PaseoClientFactory = (cfg) => {
      createdConfigs.push({ url: cfg.url, password: cfg.password });
      return {
        async connect() {},
        async close() {
          closeCount += 1;
        },
        providers: {
          async listAvailable() {
            return {
              providers: [
                { provider: 'antigravity', available: true },
                { provider: 'claude', available: false },
              ],
            };
          },
          async listModels() {
            return {
              models: [{ id: 'gemini-4-neon', isDefault: true, isSelectable: true }],
            };
          },
        },
        agents: {
          async create(opts) {
            createdAgents.push({
              provider: opts.config.provider,
              thinkingOptionId: opts.config.thinkingOptionId,
              background: opts.background,
              title: opts.title,
            });
            return {
              id: 'agt_ephemeral_1',
              workspaceId: 'wks_ephemeral_1',
              async waitForFinish() {
                return {
                  status: 'idle' as const,
                  lastMessage: 'Here is the JSON:\n```json\n{"vid_1":"Clean TV Title"}\n```',
                };
              },
              async archive() {
                agentArchived = true;
              },
            };
          },
        },
        workspaces: {
          async archive(wsId: string) {
            archivedWorkspaceId = wsId;
          },
        },
      };
    };

    const status = await testPaseoConnection('http://192.168.50.50:6767', 'my-paseo-pass', mockFactory);
    expect(status).toEqual({ ok: true, providers: ['antigravity'] });

    const res = await callLlmJson<Record<string, string>>(db, {
      systemPrompt: 'Rewrite titles',
      userPrompt: 'vid_1',
      paseoClientFactory: mockFactory,
    });
    expect(res).toEqual({ ok: true, data: { vid_1: 'Clean TV Title' } });

    // Verify WS URL, password forwarding, background: true (no push notifications), and cleanup
    expect(createdConfigs).toContainEqual({
      url: 'ws://192.168.50.50:6767/ws',
      password: 'my-paseo-pass',
    });
    expect(createdAgents[0]).toEqual({
      provider: 'antigravity/gemini-4-neon',
      thinkingOptionId: 'low',
      background: true,
      title: 'FlowTube JSON',
    });
    expect(agentArchived).toBe(true);
    expect(archivedWorkspaceId).toBe('wks_ephemeral_1');
    expect(closeCount).toBe(2);

    // Also verify bare provider name (without /model) auto-resolves default model
    updateSettings(db, { llm_model: 'antigravity' });
    const bareRes = await callLlmJson<Record<string, string>>(db, {
      systemPrompt: 'Rewrite titles',
      userPrompt: 'vid_1',
      paseoClientFactory: mockFactory,
    });
    expect(bareRes).toEqual({ ok: true, data: { vid_1: 'Clean TV Title' } });
    expect(createdAgents[1]?.provider).toBe('antigravity/gemini-4-neon');
    expect(createdAgents[1]?.background).toBe(true);

    db.close();
  });

  it('logs tune_events exactly once on StreamManager.stopAll() even if viewer emits close on end()', () => {
    const db = openDatabase(':memory:');
    db.prepare("INSERT INTO tv_channels (channel_number, name) VALUES (101, 'Tech')").run();

    const streamer = new StreamManager(db, {
      gracePeriodMs: 10,
      hwCapabilities: { nvenc: false, vaapi: false, gpuName: null },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });

    const fakeRes = new EventEmitter() as unknown as ServerResponse & {
      writableEnded: boolean;
      destroyed: boolean;
      end: () => void;
      write: () => boolean;
    };
    fakeRes.writableEnded = false;
    fakeRes.destroyed = false;
    fakeRes.write = () => true;
    fakeRes.end = () => {
      fakeRes.writableEnded = true;
      (fakeRes as unknown as EventEmitter).emit('close');
    };

    streamer.attachViewer(1, fakeRes);
    streamer.stopAll();

    const events = db.prepare('SELECT * FROM tune_events').all() as TuneEventRow[];
    expect(events).toHaveLength(1);
    db.close();
  });
});

describe('Milestone 3: AI TV Director Lineup Generator (Draft & Review)', () => {
  it('enriches subscriptions, validates/sanitizes Director draft, leaves live M3U/XMLTV unchanged until explicit Apply', async () => {
    const { app, db, streamer } = await buildServer({
      config: { dbPath: ':memory:', port: 8484 },
      logger: false,
    });

    updateSettings(db, {
      llm_provider: 'openai',
      llm_api_key: 'test-key',
      llm_model: 'gpt-4o-mini',
    });

    // Seed diverse subscriptions matching realistic cable archetypes
    const insSrc = db.prepare(
      `INSERT INTO youtube_sources (yt_channel_id, name, rss_url, uploads_per_month, avg_duration_sec, last_polled_at, is_dormant)
       VALUES (?, ?, ?, ?, ?, '2026-12-10T00:00:00Z', ?)`,
    );
    insSrc.run('UC_SRC_0000000000000001', 'Linus Tech Tips', 'https://yt/1', 25, 950, 0);
    insSrc.run('UC_SRC_0000000000000002', 'Technology Connections', 'https://yt/2', 2.5, 2100, 0);
    insSrc.run('UC_SRC_0000000000000003', 'Dropout Comedy', 'https://yt/3', 6, 1200, 0);
    insSrc.run('UC_SRC_0000000000000004', 'WAN Show Archive', 'https://yt/4', 4, 12600, 0);
    insSrc.run('UC_SRC_0000000000000005', 'Old Dormant Channel', 'https://yt/5', 0, 600, 1);

    const insVid = db.prepare(
      `INSERT INTO videos (yt_video_id, youtube_source_id, title, duration_sec, published_at, bouncer_status)
       VALUES (?, ?, ?, ?, ?, 'ok')`,
    );
    insVid.run('v_ltt_1', 1, 'INSANE $10,000 Gaming PC Build!!', 950, '2026-12-09T10:00:00Z');
    insVid.run('v_tc_1', 2, 'How Heat Pumps Actually Work', 2100, '2026-12-05T10:00:00Z');
    insVid.run('v_com_1', 3, 'Game Changer: Make Some Noise Ep 4', 1200, '2026-12-08T10:00:00Z');
    insVid.run('v_wan_1', 4, 'The WAN Show — December Live Podcast', 12600, '2026-12-07T10:00:00Z');

    // Seed an existing live channel before calling the Director
    db.prepare("INSERT INTO tv_channels (channel_number, name) VALUES (10, 'Original Live Channel')").run();
    db.prepare('INSERT INTO channel_source_map (tv_channel_id, youtube_source_id) VALUES (1, 1)').run();
    await app.inject({ method: 'POST', url: '/api/schedule/rebuild', payload: {} });

    const m3uBefore = (await app.inject({ method: 'GET', url: '/playlist.m3u' })).body;
    const epgBefore = (await app.inject({ method: 'GET', url: '/epg.xml' })).body;
    expect(m3uBefore).toContain('Original Live Channel');

    // 1. Check enrichment collects metadata + last_5_titles
    const enriched = enrichSubscriptions(db);
    expect(enriched.totalEnabled).toBe(5);
    expect(enriched.polledCount).toBe(5);
    expect(enriched.subscriptions.find((s) => s.source_id === 1)?.last_5_titles).toEqual([
      'INSANE $10,000 Gaming PC Build!!',
    ]);
    expect(enriched.subscriptions.find((s) => s.source_id === 5)?.is_dormant).toBe(true);

    // 2. Run Director proposal (with mocked LLM returning realistic cable lineup + one invalid source_id 9999 to test sanitization)
    let capturedPrompt = '';
    let capturedMaxTokens = 0;
    const mockProposal = {
      director_memo:
        "Alright, listen up — we're splitting your glossy tech fireworks from the slow-burn workbench stuff, giving Comedy its own looping home, parking WAN Show in a late-night Talkshow slot, and tucking dormant feeds onto Channel 999 Public Access.",
      channels: [
        {
          channel_number: 1,
          name: 'Tech Pulse',
          vibe: 'Fast-paced glossy tech entertainment',
          rewrite_titles: true,
          loop_pool: true,
          repeat_cooldown_hours: 24,
          broadcast_start_hour: null,
          broadcast_end_hour: null,
          source_ids: [1, 9999], // 9999 is invalid and must be stripped!
          rationale: 'High-energy tech reviews with clickbait scrubbing enabled.',
        },
        {
          channel_number: 2,
          name: 'Workbench & Deep Dive',
          vibe: 'Calm, methodical engineering explanations',
          rewrite_titles: false,
          loop_pool: true,
          repeat_cooldown_hours: 48,
          broadcast_start_hour: null,
          broadcast_end_hour: null,
          source_ids: [2],
          rationale: 'Longer explanatory episodes kept separate from hype tech.',
        },
        {
          channel_number: 3,
          name: 'Comedy Centrality',
          vibe: 'Lighthearted improv and sketches',
          rewrite_titles: false,
          loop_pool: true,
          repeat_cooldown_hours: 72,
          broadcast_start_hour: null,
          broadcast_end_hour: null,
          source_ids: [3],
          rationale: 'Dedicated Comedy channel looping a healthy backlog.',
        },
        {
          channel_number: 4,
          name: 'Late Night Talkshow',
          vibe: 'Long-form unscripted podcasts and VODs',
          rewrite_titles: false,
          loop_pool: false,
          repeat_cooldown_hours: 48,
          broadcast_start_hour: '20:00',
          broadcast_end_hour: '02:00',
          source_ids: [4],
          rationale: 'Dedicated evening Talkshow window so 3-4h episodes do not loop 24/7.',
        },
        {
          channel_number: 999,
          name: 'Public Access',
          vibe: 'Dormant & oddball archive',
          rewrite_titles: false,
          loop_pool: true,
          repeat_cooldown_hours: 72,
          broadcast_start_hour: null,
          broadcast_end_hour: null,
          source_ids: [5],
          rationale: 'Keeps dormant feeds out of prime channels.',
        },
      ],
    };

    const mockFetch = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        max_tokens?: number;
        messages?: Array<{ role: string; content: string }>;
      };
      capturedMaxTokens = body.max_tokens ?? 0;
      capturedPrompt = body.messages?.map((m) => m.content).join('\n') ?? '';
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify(mockProposal) } }],
        }),
      };
    }) as unknown as typeof fetch;

    const propRes = await proposeInitialLineup(db, { fetchFn: mockFetch });
    expect(propRes.ok).toBe(true);
    if (!propRes.ok) throw new Error('expected ok');

    expect(capturedMaxTokens).toBe(16384);
    expect(capturedPrompt).toContain('INSANE $10,000 Gaming PC Build!!');
    expect(propRes.draft.status).toBe('pending');
    expect(propRes.draft.channels).toHaveLength(5);
    // Invalid source_id 9999 stripped by sanitizer
    expect(propRes.draft.channels[0].source_ids).toEqual([1]);

    // 3. CRITICAL: Live M3U and XMLTV MUST remain completely unchanged before Apply!
    const m3uStillOld = (await app.inject({ method: 'GET', url: '/playlist.m3u' })).body;
    const epgStillOld = (await app.inject({ method: 'GET', url: '/epg.xml' })).body;
    expect(m3uStillOld).toBe(m3uBefore);
    expect(epgStillOld).toBe(epgBefore);

    // 4. GET /api/director/drafts returns the pending draft
    const listRes = await app.inject({ method: 'GET', url: '/api/director/drafts' });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().latestPending.id).toBe(propRes.draft.id);

    // 5. Apply draft with a user edit (renaming Ch 1 to "Tech Pulse HD")
    const edited = propRes.draft.channels.map((c) =>
      c.channel_number === 1 ? { ...c, name: 'Tech Pulse HD' } : c,
    );
    const applyRes = await app.inject({
      method: 'POST',
      url: `/api/director/drafts/${propRes.draft.id}/apply`,
      payload: { channels: edited },
    });
    expect(applyRes.statusCode).toBe(200);
    expect(applyRes.json().draft.status).toBe('applied');
    expect(applyRes.json().draft.applied_at).toBeTruthy();

    // Live M3U now reflects the applied & user-edited lineup
    const m3uAfter = (await app.inject({ method: 'GET', url: '/playlist.m3u' })).body;
    expect(m3uAfter).not.toContain('Original Live Channel');
    expect(m3uAfter).toContain('Tech Pulse HD');
    expect(m3uAfter).toContain('Late Night Talkshow');
    expect(m3uAfter).toContain('Public Access');

    // 6. Test discard flow does not alter live channels
    const propRes2 = await proposeInitialLineup(db, { fetchFn: mockFetch });
    expect(propRes2.ok).toBe(true);
    if (!propRes2.ok) throw new Error('expected ok');
    const discarded = discardDirectorDraft(db, propRes2.draft.id);
    expect(discarded.status).toBe('discarded');
    expect(listDirectorDrafts(db)[0].status).toBe('discarded');
    expect((await app.inject({ method: 'GET', url: '/playlist.m3u' })).body).toContain('Tech Pulse HD');

    // 7. Sanitizer deduplicates duplicate channel numbers and invalid broadcast hours
    const cleaned = sanitizeChannels(
      [
        { channel_number: 5, name: 'A', source_ids: [1], broadcast_start_hour: 'bad', broadcast_end_hour: '02:00' },
        { channel_number: 5, name: 'B', source_ids: [2] },
      ],
      new Set([1, 2]),
    );
    expect(cleaned[0].broadcast_start_hour).toBeNull();
    expect(cleaned[0].broadcast_end_hour).toBeNull();
    expect(cleaned[0].channel_number).not.toBe(cleaned[1].channel_number);

    // 8. Fails safely when LLM disabled
    updateSettings(db, { llm_provider: 'disabled' });
    const disabledRes = await proposeInitialLineup(db);
    expect(disabledRes.ok).toBe(false);
    if (!disabledRes.ok) expect(disabledRes.disabled).toBe(true);

    streamer.stopAll();
    await app.close();
    db.close();
  });

  it('applyDirectorDraft upserts in place by channel_number, preserving id, dayparts, post-prime settings, and tune_events', async () => {
    const db = openDatabase(':memory:');
    db.prepare(
      "INSERT INTO youtube_sources (yt_channel_id, name, rss_url) VALUES ('UC_KEEP_0000000000000001', 'KeepSrc', 'https://yt/1')",
    ).run();
    db.prepare(
      "INSERT INTO youtube_sources (yt_channel_id, name, rss_url) VALUES ('UC_NEW_00000000000000002', 'NewSrc', 'https://yt/2')",
    ).run();

    // Existing Ch 101 (retained) with daypart, Plex post-prime config, and tune_event
    db.prepare(
      `INSERT INTO tv_channels (channel_number, name, post_prime_source, post_prime_config, post_prime_start)
       VALUES (101, 'Old Tech Name', 'plex_library_genre', '{"library_id":"1","genre":"Sci-Fi"}', '23:00')`,
    ).run();
    // Existing Ch 202 (dropped)
    db.prepare("INSERT INTO tv_channels (channel_number, name) VALUES (202, 'Dropped Channel')").run();

    const retainedBefore = db.prepare('SELECT id FROM tv_channels WHERE channel_number = 101').get() as {
      id: number;
    };
    db.prepare(
      `INSERT INTO dayparts (tv_channel_id, name, start_time, end_time, min_duration_sec, max_duration_sec)
       VALUES (?, 'Morning Shorts', '07:00', '11:00', 0, 900)`,
    ).run(retainedBefore.id);
    db.prepare(
      `INSERT INTO tune_events (tv_channel_id, started_at, ended_at, duration_sec, is_surf_flip)
       VALUES (?, '2026-12-09T20:00:00Z', '2026-12-09T20:30:00Z', 1800, 0)`,
    ).run(retainedBefore.id);

    // Insert a pending draft that keeps Ch 101 (renamed), drops Ch 202, and adds Ch 303
    const proposal = {
      director_memo: 'Updated dial.',
      channels: [
        {
          channel_number: 101,
          name: 'Tech Pulse Renamed',
          vibe: 'Fast tech',
          rewrite_titles: true,
          loop_pool: true,
          repeat_cooldown_hours: 12,
          broadcast_start_hour: null,
          broadcast_end_hour: null,
          source_ids: [1, 2],
          rationale: 'Keep Ch 101.',
        },
        {
          channel_number: 303,
          name: 'Brand New Net',
          vibe: 'Fresh',
          rewrite_titles: false,
          loop_pool: false,
          repeat_cooldown_hours: 48,
          broadcast_start_hour: '20:00',
          broadcast_end_hour: '02:00',
          source_ids: [2],
          rationale: 'Add Ch 303.',
        },
      ],
    };
    const draftInfo = db
      .prepare("INSERT INTO director_drafts (kind, status, director_memo, proposal_json) VALUES ('ratings_review', 'pending', 'Updated dial.', ?)")
      .run(JSON.stringify(proposal));

    await applyDirectorDraft(db, Number(draftInfo.lastInsertRowid));

    // Ch 101 kept exact same id, dayparts, post_prime_source, and tune_events!
    const retainedAfter = db
      .prepare('SELECT * FROM tv_channels WHERE channel_number = 101')
      .get() as {
      id: number;
      name: string;
      post_prime_source: string;
      post_prime_config: string;
      rewrite_titles: number;
    };
    expect(retainedAfter.id).toBe(retainedBefore.id);
    expect(retainedAfter.name).toBe('Tech Pulse Renamed');
    expect(retainedAfter.rewrite_titles).toBe(1);
    expect(retainedAfter.post_prime_source).toBe('plex_library_genre');
    expect(retainedAfter.post_prime_config).toContain('Sci-Fi');

    const dayparts = db.prepare('SELECT * FROM dayparts WHERE tv_channel_id = ?').all(retainedBefore.id);
    expect(dayparts).toHaveLength(1);

    const tuneEvents = db.prepare('SELECT * FROM tune_events WHERE tv_channel_id = ?').all(retainedBefore.id);
    expect(tuneEvents).toHaveLength(1);

    // Ch 202 was removed; Ch 303 was added
    expect(db.prepare('SELECT * FROM tv_channels WHERE channel_number = 202').get()).toBeUndefined();
    expect(db.prepare('SELECT * FROM tv_channels WHERE channel_number = 303').get()).toBeDefined();

    db.close();
  });
});
