import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/index.js';
import {
  extractVideoId,
  parseChannelSearchHtml,
  parseQuickGrabJson,
  parseTakeoutCsv,
  parseYoutubeRssXml,
  resolveChannelInput,
} from '../src/services/youtube.js';
import { evaluateBouncerStatus, reevaluateAllVideos } from '../src/services/bouncer.js';
import { updateSettings } from '../src/services/settings.js';

describe('YouTube subscription & RSS ingestion', () => {
  it('parses Google Takeout CSV with quoted titles', () => {
    const csv = [
      'Channel Id,Channel Url,Channel Title',
      'UCBJycsmduvYEL83R_U4JriQ,http://www.youtube.com/channel/UCBJycsmduvYEL83R_U4JriQ,Marques Brownlee',
      'UC2C_jShtL725hvbm1arSV9w,http://www.youtube.com/channel/UC2C_jShtL725hvbm1arSV9w,"CGP Grey, Inc."',
    ].join('\n');

    const res = parseTakeoutCsv(csv);
    expect(res).toHaveLength(2);
    expect(res[0].ytChannelId).toBe('UCBJycsmduvYEL83R_U4JriQ');
    expect(res[0].name).toBe('Marques Brownlee');
    expect(res[1].name).toBe('CGP Grey, Inc.');
    expect(res[1].rssUrl).toContain('channel_id=UC2C_jShtL725hvbm1arSV9w');
  });

  it('parses Quick-Grab JSON subscription exports', async () => {
    const json = JSON.stringify([
      { ytChannelId: 'UCHnyfMqiRRG1u-2MsSQLbXA', name: 'Veritasium' },
      { ytChannelId: 'UCBJycsmduvYEL83R_U4JriQ', name: 'Marques Brownlee' },
    ]);

    const res = await parseQuickGrabJson(json);
    expect(res.failed).toHaveLength(0);
    expect(res.parsed).toHaveLength(2);
    expect(res.parsed[0].ytChannelId).toBe('UCHnyfMqiRRG1u-2MsSQLbXA');
    expect(res.parsed[0].name).toBe('Veritasium');
  });

  it('extracts video IDs and resolves creator channel from video URLs', async () => {
    expect(extractVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(extractVideoId('https://youtu.be/dQw4w9WgXcQ?si=123')).toBe('dQw4w9WgXcQ');
    expect(extractVideoId('https://www.youtube.com/shorts/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');

    const mockFetch = (async () => ({
      ok: true,
      text: async () =>
        '<html><script>{"channelId":"UCuAXFkgsw1L7xaCfnd5JJOw","ownerChannelName":"Rick Astley"}</script></html>',
    })) as unknown as typeof fetch;

    const resolved = await resolveChannelInput('https://youtu.be/dQw4w9WgXcQ', mockFetch);
    expect(resolved?.ytChannelId).toBe('UCuAXFkgsw1L7xaCfnd5JJOw');
    expect(resolved?.name).toBe('Rick Astley');
  });

  it('parses YouTube channel search HTML results', () => {
    const fakeData = {
      contents: {
        sectionListRenderer: {
          contents: [
            {
              channelRenderer: {
                channelId: 'UCHnyfMqiRRG1u-2MsSQLbXA',
                title: { simpleText: 'Veritasium' },
                navigationEndpoint: { browseEndpoint: { canonicalBaseUrl: '/@veritasium' } },
                videoCountText: { simpleText: '17M subscribers' },
                thumbnail: { thumbnails: [{ url: '//yt3.googleusercontent.com/abc' }] },
                descriptionSnippet: { runs: [{ text: 'Science videos' }] },
              },
            },
          ],
        },
      },
    };
    const html = `<html><script>var ytInitialData = ${JSON.stringify(fakeData)};</script></html>`;
    const results = parseChannelSearchHtml(html);
    expect(results).toHaveLength(1);
    expect(results[0].ytChannelId).toBe('UCHnyfMqiRRG1u-2MsSQLbXA');
    expect(results[0].handle).toBe('@veritasium');
    expect(results[0].thumbnailUrl).toBe('https://yt3.googleusercontent.com/abc');
  });

  it('parses YouTube Atom RSS XML feeds', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/">
        <title>Test Tech</title>
        <entry>
          <yt:videoId>dQw4w9WgXcQ</yt:videoId>
          <title>Deep Dive Review</title>
          <published>2026-10-01T12:00:00+00:00</published>
          <media:group>
            <media:description>Full hardware teardown</media:description>
            <media:thumbnail url="https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg" />
            <media:community>
              <media:statistics views="50000" />
            </media:community>
          </media:group>
        </entry>
      </feed>`;

    const parsed = parseYoutubeRssXml(xml);
    expect(parsed.channelTitle).toBe('Test Tech');
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.entries[0].ytVideoId).toBe('dQw4w9WgXcQ');
    expect(parsed.entries[0].views).toBe(50000);
  });
});

describe('Vote-Ratio Bouncer', () => {
  it('evaluates RYD ratio and falls back to like/view ratio', () => {
    expect(evaluateBouncerStatus(0.92, null, 0.75, 'graveyard')).toBe('ok');
    expect(evaluateBouncerStatus(0.55, null, 0.75, 'graveyard')).toBe('graveyard');
    expect(evaluateBouncerStatus(0.55, null, 0.75, 'block')).toBe('blocked');
    expect(evaluateBouncerStatus(0.55, null, 0.75, 'allow')).toBe('ok');

    // Fallback to like/view ratio when RYD is null
    expect(evaluateBouncerStatus(null, 0.05, 0.75, 'block')).toBe('ok');
    expect(evaluateBouncerStatus(null, 0.005, 0.75, 'block')).toBe('blocked');
  });

  it('re-evaluates all cached videos when settings change', () => {
    const db = openDatabase(':memory:');
    db.prepare(
      "INSERT INTO youtube_sources (yt_channel_id, name, rss_url) VALUES ('UC1111111111111111111111', 'Src', 'https://example.com')",
    ).run();
    db.prepare(
      `INSERT INTO videos (yt_video_id, youtube_source_id, title, duration_sec, published_at, ryd_ratio, bouncer_status)
       VALUES ('vid1', 1, 'Low Rated', 600, '2026-10-01T00:00:00Z', 0.60, 'graveyard')`,
    ).run();

    updateSettings(db, { vote_bouncer_action: 'block', vote_bouncer_min_ratio: 0.75 });
    reevaluateAllVideos(db);

    const row = db.prepare("SELECT bouncer_status FROM videos WHERE yt_video_id = 'vid1'").get() as {
      bouncer_status: string;
    };
    expect(row.bouncer_status).toBe('blocked');
    db.close();
  });
});
