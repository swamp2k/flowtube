import { describe, expect, it } from 'vitest';
import { openDatabase, type VideoRow } from '../src/db/index.js';
import { updateSettings } from '../src/services/settings.js';
import { rewritePendingTitles } from '../src/services/titleRewriter.js';
import { pollAllSources } from '../src/services/youtube.js';
import { rebuildAllSchedules } from '../src/services/scheduler.js';
import { generateXmltv } from '../src/services/epg.js';

describe('Milestone 2: Per-Channel AI Clickbait Title Rewriter', () => {
  it('rewrites 5+ clickbait titles for rewrite_titles=1 channels while leaving rewrite_titles=0 untouched and preserving original title', async () => {
    const db = openDatabase(':memory:');
    updateSettings(db, {
      llm_provider: 'openai',
      llm_api_key: 'test-key',
      llm_model: 'gpt-4o-mini',
    });

    // Source 1 -> Channel 101 (rewrite_titles = 1, clickbait tech entertainment)
    // Source 2 -> Channel 102 (rewrite_titles = 0, clean workbench channel)
    db.prepare(
      "INSERT INTO youtube_sources (yt_channel_id, name, rss_url) VALUES ('UC_TECH_HYPE_00000000001', 'HypeTech', 'https://example.com/rss1')",
    ).run();
    db.prepare(
      "INSERT INTO youtube_sources (yt_channel_id, name, rss_url) VALUES ('UC_CLEAN_LAB_00000000002', 'WorkbenchLab', 'https://example.com/rss2')",
    ).run();

    db.prepare(
      "INSERT INTO tv_channels (channel_number, name, rewrite_titles) VALUES (101, 'Tech Pulse', 1)",
    ).run();
    db.prepare(
      "INSERT INTO tv_channels (channel_number, name, rewrite_titles) VALUES (102, 'Workbench', 0)",
    ).run();
    db.prepare('INSERT INTO channel_source_map (tv_channel_id, youtube_source_id) VALUES (1, 1)').run();
    db.prepare('INSERT INTO channel_source_map (tv_channel_id, youtube_source_id) VALUES (2, 2)').run();

    const insVid = db.prepare(
      `INSERT INTO videos (yt_video_id, youtube_source_id, title, duration_sec, published_at, bouncer_status)
       VALUES (?, ?, ?, 900, '2026-12-09T12:00:00Z', 'ok')`,
    );

    // 5 clickbait titles on opt-in channel (rewrite_titles = 1)
    const clickbaitVideos = [
      ['vid_cb_1', "I BOUGHT THE $9,999 RTX 5090 AND YOU WON'T BELIEVE WHAT HAPPENED!! 🤯"],
      ['vid_cb_2', 'INSANE!! Apple M4 Max MacBook Pro DESTROYS Everything?! (Part 2)'],
      ['vid_cb_3', 'STOP BUYING OLED TVs!! LG C5 EXPOSED in Brutal Test!!'],
      ['vid_cb_4', 'THIS $49 Mini PC Is ACTUALLY UNBELIEVABLE — Episode 14'],
      ['vid_cb_5', 'THEY LIED TO US!! Sony WH-1000XM6 Honest 30-Day Review!!!'],
    ];
    for (const [id, title] of clickbaitVideos) insVid.run(id, 1, title);

    // 2 untouched titles on opt-out channel (rewrite_titles = 0)
    const untouchedVideos = [
      ['vid_clean_1', 'Repairing a 1984 Tektronix 2465 Oscilloscope — Part 3'],
      ['vid_clean_2', 'Understanding Buck Converter Layout and EMI'],
    ];
    for (const [id, title] of untouchedVideos) insVid.run(id, 2, title);

    const llmRewrites: Record<string, string> = {
      vid_cb_1: 'RTX 5090 Hands-On Benchmark Review',
      vid_cb_2: 'Apple M4 Max MacBook Pro Performance Test (Part 2)',
      vid_cb_3: 'LG C5 OLED TV Long-Term Evaluation',
      vid_cb_4: 'Budget $49 Mini PC Review — Episode 14',
      vid_cb_5: 'Sony WH-1000XM6 30-Day Review',
    };

    const sentVideoIds: string[] = [];
    const mockFetch = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages?: Array<{ role: string; content: string }>;
      };
      const userContent = body.messages?.find((m) => m.role === 'user')?.content ?? '';
      for (const id of [...clickbaitVideos.map((v) => v[0]), ...untouchedVideos.map((v) => v[0])]) {
        if (userContent.includes(id)) sentVideoIds.push(id);
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify(llmRewrites) } }],
        }),
      };
    }) as unknown as typeof fetch;

    const rwRes = await rewritePendingTitles(db, { fetchFn: mockFetch });
    expect(rwRes.candidates).toBe(5);
    expect(rwRes.rewritten).toBe(5);
    expect(rwRes.errors).toHaveLength(0);
    expect(rwRes.skippedDisabled).toBe(false);

    // Ensure opt-out channel videos were NEVER sent to the LLM
    expect(sentVideoIds).toHaveLength(5);
    expect(sentVideoIds).not.toContain('vid_clean_1');
    expect(sentVideoIds).not.toContain('vid_clean_2');

    // Verify original `title` is preserved AND `epg_title` holds the rewritten title
    const rows = db
      .prepare(
        `SELECT v.yt_video_id, v.title, v.epg_title, c.name AS channel_name, c.rewrite_titles
         FROM videos v
         INNER JOIN channel_source_map csm ON csm.youtube_source_id = v.youtube_source_id
         INNER JOIN tv_channels c ON c.id = csm.tv_channel_id
         ORDER BY c.channel_number ASC, v.yt_video_id ASC`,
      )
      .all() as Array<{
      yt_video_id: string;
      title: string;
      epg_title: string | null;
      channel_name: string;
      rewrite_titles: number;
    }>;

    for (const [id, origTitle] of clickbaitVideos) {
      const row = rows.find((r) => r.yt_video_id === id)!;
      expect(row.title).toBe(origTitle); // original title untouched!
      expect(row.epg_title).toBe(llmRewrites[id]);
    }
    for (const [id, origTitle] of untouchedVideos) {
      const row = rows.find((r) => r.yt_video_id === id)!;
      expect(row.title).toBe(origTitle);
      expect(row.epg_title).toBeNull();
    }

    // Verify XMLTV outputs rewritten titles for Ch 101 and original titles for Ch 102
    await rebuildAllSchedules(db, { now: new Date('2026-12-10T10:00:00Z'), horizonHours: 3 });
    const xml = generateXmltv(db);
    expect(xml).toContain('<title lang="en">RTX 5090 Hands-On Benchmark Review</title>');
    expect(xml).toContain('Repairing a 1984 Tektronix 2465 Oscilloscope — Part 3');

    // Verify toggling rewrite_titles OFF immediately reverts XMLTV to original title without mutating DB
    db.prepare('UPDATE tv_channels SET rewrite_titles = 0 WHERE id = 1').run();
    await rebuildAllSchedules(db, { now: new Date('2026-12-10T10:00:00Z'), horizonHours: 3 });
    const xmlReverted = generateXmltv(db);
    expect(xmlReverted).toContain('RTX 5090 AND YOU WON&apos;T BELIEVE WHAT HAPPENED');
    const dbRow = db.prepare("SELECT epg_title FROM videos WHERE yt_video_id = 'vid_cb_1'").get() as {
      epg_title: string | null;
    };
    expect(dbRow.epg_title).toBe('RTX 5090 Hands-On Benchmark Review');

    db.close();
  });

  it('triggers batched title rewriting automatically during pollAllSources for newly ingested videos', async () => {
    const db = openDatabase(':memory:');
    updateSettings(db, { llm_provider: 'openai', llm_api_key: 'test-key' });

    db.prepare(
      "INSERT INTO youtube_sources (yt_channel_id, name, rss_url) VALUES ('UC_POLL_TEST_00000000001', 'PollChan', 'https://www.youtube.com/feeds/videos.xml?channel_id=UC_POLL_TEST_00000000001')",
    ).run();
    db.prepare("INSERT INTO tv_channels (channel_number, name, rewrite_titles) VALUES (105, 'Auto Rewrite', 1)").run();
    db.prepare('INSERT INTO channel_source_map (tv_channel_id, youtube_source_id) VALUES (1, 1)').run();

    const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/">
        <title>PollChan</title>
        <entry>
          <yt:videoId>pollVid0001</yt:videoId>
          <title>MIND BLOWN!! Framework 16 GPU Upgrade REVIEW!!</title>
          <published>2026-12-10T10:00:00Z</published>
          <media:group><media:description>Review</media:description></media:group>
        </entry>
      </feed>`;

    const mockFetch = (async (url: string, init?: RequestInit) => {
      if (url.includes('/feeds/videos.xml')) return { ok: true, status: 200, text: async () => rssXml };
      if (url.includes('/shorts/') && init?.method === 'HEAD') return { ok: false, status: 303 };
      if (url.includes('/watch?v=')) return { ok: true, status: 200, text: async () => '"lengthSeconds":"840"' };
      if (url.includes('returnyoutubedislikeapi.com')) {
        return { ok: true, status: 200, json: async () => ({ likes: 900, dislikes: 20, viewCount: 15000 }) };
      }
      if (url.includes('/chat/completions')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [
              {
                message: {
                  content: JSON.stringify({ pollVid0001: 'Framework 16 GPU Upgrade Review' }),
                },
              },
            ],
          }),
        };
      }
      return { ok: false, status: 404, text: async () => '' };
    }) as unknown as typeof fetch;

    const pollRes = await pollAllSources(db, mockFetch, { now: new Date('2026-12-10T12:00:00Z') });
    expect(pollRes.added).toBe(1);
    expect(pollRes.titlesRewritten).toBe(1);

    const vid = db.prepare("SELECT * FROM videos WHERE yt_video_id = 'pollVid0001'").get() as VideoRow;
    expect(vid.title).toBe('MIND BLOWN!! Framework 16 GPU Upgrade REVIEW!!');
    expect(vid.epg_title).toBe('Framework 16 GPU Upgrade Review');

    db.close();
  });

  it('fails safely when LLM is disabled or errors, leaving epg_title NULL and falling back to original title in XMLTV', async () => {
    const db = openDatabase(':memory:');
    db.prepare(
      "INSERT INTO youtube_sources (yt_channel_id, name, rss_url) VALUES ('UC_FAIL_SAFE_00000000001', 'TechChan', 'https://example.com/rss')",
    ).run();
    db.prepare("INSERT INTO tv_channels (channel_number, name, rewrite_titles) VALUES (106, 'FailSafe', 1)").run();
    db.prepare('INSERT INTO channel_source_map (tv_channel_id, youtube_source_id) VALUES (1, 1)').run();
    db.prepare(
      `INSERT INTO videos (yt_video_id, youtube_source_id, title, duration_sec, published_at, bouncer_status)
       VALUES ('fs_vid_1', 1, 'CRAZY Linux Kernel 6.18 Benchmarks!!', 1200, '2026-12-09T12:00:00Z', 'ok')`,
    ).run();

    // Case 1: LLM disabled (default)
    const disabledRes = await rewritePendingTitles(db);
    expect(disabledRes.skippedDisabled).toBe(true);
    expect(disabledRes.rewritten).toBe(0);

    // Case 2: LLM enabled but returns HTTP 503 error
    updateSettings(db, { llm_provider: 'openai', llm_api_key: 'bad-key' });
    const failingFetch = (async () => ({ ok: false, status: 503 })) as unknown as typeof fetch;
    const errRes = await rewritePendingTitles(db, { fetchFn: failingFetch });
    expect(errRes.rewritten).toBe(0);
    expect(errRes.errors.length).toBeGreaterThan(0);

    // epg_title stays NULL and XMLTV cleanly falls back to original title
    const vid = db.prepare("SELECT * FROM videos WHERE yt_video_id = 'fs_vid_1'").get() as VideoRow;
    expect(vid.epg_title).toBeNull();
    await rebuildAllSchedules(db, { now: new Date('2026-12-10T10:00:00Z'), horizonHours: 2 });
    expect(generateXmltv(db)).toContain('<title lang="en">CRAZY Linux Kernel 6.18 Benchmarks!!</title>');

    db.close();
  });
});
