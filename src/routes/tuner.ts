import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DB, TvChannelRow } from '../db/index.js';
import type { AppConfig } from '../config.js';
import {
  generateHdhrDeviceXml,
  generateHdhrDiscover,
  generateHdhrLineup,
  generateHdhrLineupStatus,
  generateM3u,
  generateXmltv,
} from '../services/epg.js';
import type { StreamManager } from '../services/streamer.js';
import { LOGO_EXT_CONTENT_TYPES, PosterService, resolveLogosDir } from '../services/posters.js';
import {
  buildXtreamAuthResponse,
  getXtreamEpgListings,
  getXtreamLiveCategories,
  getXtreamLiveStreams,
  verifyXtreamAuth,
} from '../services/xtream.js';

function resolveBaseUrl(req: FastifyRequest, config: AppConfig): string {
  if (config.hostUrl) return config.hostUrl;
  const proto = (req.headers['x-forwarded-proto'] as string) || req.protocol || 'http';
  const host = (req.headers['x-forwarded-host'] as string) || req.headers.host || `localhost:${config.port}`;
  return `${proto}://${host}`;
}

export function registerTunerRoutes(
  app: FastifyInstance,
  db: DB,
  config: AppConfig,
  streamer: StreamManager,
): void {
  const posters = new PosterService(config.cacheDir);

  // M3U Playlist (Jellyfin / IPTV)
  app.get('/playlist.m3u', async (req, reply) => {
    const baseUrl = resolveBaseUrl(req, config);
    const body = generateM3u(db, baseUrl);
    reply.header('Content-Type', 'audio/x-mpegurl; charset=utf-8');
    return reply.send(body);
  });

  // XMLTV 24-hour EPG (Jellyfin & Plex)
  app.get('/epg.xml', async (req, reply) => {
    const baseUrl = resolveBaseUrl(req, config);
    const body = generateXmltv(db, baseUrl);
    reply.header('Content-Type', 'application/xml; charset=utf-8');
    return reply.send(body);
  });

  // Auto-generated broadcast channel logo (400x240 PNG)
  app.get<{ Params: { channelFile: string } }>('/art/channel/:channelFile', async (req, reply) => {
    const rawId = req.params.channelFile.replace(/\.png$/i, '');
    const channelId = Number(rawId);
    if (!Number.isInteger(channelId) || channelId <= 0) {
      return reply.code(400).send({ error: 'Invalid channelId' });
    }
    const ch = db
      .prepare('SELECT id, channel_number, name FROM tv_channels WHERE id = ?')
      .get(channelId) as Pick<TvChannelRow, 'id' | 'channel_number' | 'name'> | undefined;
    if (!ch) {
      return reply.code(404).send({ error: 'Channel not found' });
    }

    const buf = await posters.getChannelLogo({
      channelNumber: ch.channel_number,
      channelName: ch.name,
    });
    if (!buf) {
      return reply.code(503).send({ error: 'Channel logo rendering unavailable' });
    }
    reply.header('Content-Type', 'image/png');
    reply.header('Cache-Control', 'public, max-age=86400');
    return reply.send(buf);
  });

  // User-uploaded persistent channel logos (/art/uploads/:filename)
  app.get<{ Params: { filename: string } }>('/art/uploads/:filename', async (req, reply) => {
    const filename = req.params.filename;
    if (!/^[a-zA-Z0-9._-]+$/.test(filename) || filename.includes('..')) {
      return reply.code(400).send({ error: 'Invalid filename' });
    }
    const ext = path.extname(filename).toLowerCase();
    const contentType = LOGO_EXT_CONTENT_TYPES[ext];
    if (!contentType) {
      return reply.code(404).send({ error: 'Unsupported file type' });
    }
    const filePath = path.join(resolveLogosDir(config), filename);
    if (!fs.existsSync(filePath)) {
      return reply.code(404).send({ error: 'Logo not found' });
    }
    reply.header('Content-Type', contentType);
    reply.header('Cache-Control', 'public, max-age=86400');
    return reply.send(fs.readFileSync(filePath));
  });

  // Auto-generated 2:3 TV show & off-air/maintenance posters (600x900 JPEG)
  app.get<{ Params: { channelId: string; kind: string; file: string } }>(
    '/art/poster/:channelId/:kind/:file',
    async (req, reply) => {
      const channelId = Number(req.params.channelId);
      if (!Number.isInteger(channelId) || channelId <= 0) {
        return reply.code(400).send({ error: 'Invalid channelId' });
      }
      const ch = db
        .prepare('SELECT id, channel_number, name, rewrite_titles FROM tv_channels WHERE id = ?')
        .get(channelId) as
        | Pick<TvChannelRow, 'id' | 'channel_number' | 'name' | 'rewrite_titles'>
        | undefined;
      if (!ch) {
        return reply.code(404).send({ error: 'Channel not found' });
      }

      const kind = req.params.kind;
      const externalId = decodeURIComponent(req.params.file.replace(/\.jpe?g$/i, ''));

      if (kind === 'off_air' || kind === 'maintenance') {
        const slot = db
          .prepare(
            `SELECT description, title FROM schedule_slots
             WHERE tv_channel_id = ? AND item_type = 'maintenance'
             ORDER BY id DESC LIMIT 1`,
          )
          .get(ch.id) as { description: string | null; title: string } | undefined;

        const buf = await posters.getSlatePoster({
          channelNumber: ch.channel_number,
          channelName: ch.name,
          kind,
          subtitle: slot?.description || slot?.title || undefined,
        });
        if (!buf) {
          return reply.code(503).send({ error: 'Slate poster rendering unavailable' });
        }
        reply.header('Content-Type', 'image/jpeg');
        reply.header('Cache-Control', 'public, max-age=86400');
        return reply.send(buf);
      }

      if (kind === 'youtube') {
        const video = db
          .prepare(
            `SELECT v.title, v.epg_title, v.thumbnail_url, s.name AS creator_name
             FROM videos v
             LEFT JOIN youtube_sources s ON s.id = v.youtube_source_id
             WHERE v.yt_video_id = ?`,
          )
          .get(externalId) as
          | {
              title: string;
              epg_title: string | null;
              thumbnail_url: string | null;
              creator_name: string | null;
            }
          | undefined;

        const slotFallback = !video
          ? (db
              .prepare(
                `SELECT title, thumbnail_url FROM schedule_slots
                 WHERE tv_channel_id = ? AND external_id = ?
                 ORDER BY id DESC LIMIT 1`,
              )
              .get(ch.id, externalId) as { title: string; thumbnail_url: string | null } | undefined)
          : undefined;

        const displayTitle = video
          ? ch.rewrite_titles && video.epg_title
            ? video.epg_title
            : video.title
          : slotFallback?.title || ch.name;

        const buf = await posters.getYoutubeShowPoster({
          videoId: externalId,
          channelNumber: ch.channel_number,
          channelName: ch.name,
          title: displayTitle,
          creatorName: video?.creator_name ?? undefined,
          fallbackThumbUrl: video?.thumbnail_url ?? slotFallback?.thumbnail_url ?? null,
        });
        if (!buf) {
          return reply.code(404).send({ error: 'Poster not available' });
        }
        reply.header('Content-Type', 'image/jpeg');
        reply.header('Cache-Control', 'public, max-age=86400');
        return reply.send(buf);
      }

      return reply.code(400).send({ error: 'Unsupported poster kind' });
    },
  );

  // HDHomeRun Emulation for Plex Live TV & DVR
  app.get('/discover.json', async (req, reply) => {
    const baseUrl = resolveBaseUrl(req, config);
    return reply.send(generateHdhrDiscover(baseUrl, config.tunerCount));
  });

  app.get('/lineup_status.json', async (_req, reply) => {
    return reply.send(generateHdhrLineupStatus());
  });

  app.get('/lineup.json', async (req, reply) => {
    const baseUrl = resolveBaseUrl(req, config);
    return reply.send(generateHdhrLineup(db, baseUrl));
  });

  app.get('/device.xml', async (req, reply) => {
    const baseUrl = resolveBaseUrl(req, config);
    reply.header('Content-Type', 'application/xml; charset=utf-8');
    return reply.send(generateHdhrDeviceXml(baseUrl));
  });

  // Fast HEAD probe for IPTV/Jellyfin M3UTunerHost MIME-type checks (avoids 100s hang)
  app.head<{ Params: { channelId: string } }>('/stream/:channelId', async (req, reply) => {
    const channelId = Number(req.params.channelId);
    if (!Number.isInteger(channelId) || channelId <= 0) {
      return reply.code(400).send();
    }

    const channel = db
      .prepare('SELECT id FROM tv_channels WHERE id = ? AND enabled = 1')
      .get(channelId) as Pick<TvChannelRow, 'id'> | undefined;

    if (!channel) {
      return reply.code(404).send();
    }

    // Fire-and-forget prewarm so the follow-up GET /stream/:channelId starts faster
    void streamer.prewarmChannel(channel.id).catch(() => {});

    reply.header('Content-Type', 'video/mp2t');
    reply.header('Cache-Control', 'no-cache, no-store');
    return reply.code(200).send();
  });

  // Lazy On-Demand Stream Proxy (MPEG-TS)
  app.get<{ Params: { channelId: string } }>(
    '/stream/:channelId',
    { exposeHeadRoute: false },
    async (req, reply) => {
      const channelId = Number(req.params.channelId);
      if (!Number.isInteger(channelId) || channelId <= 0) {
        return reply.code(400).send({ error: 'Invalid channelId' });
      }

      const channel = db
        .prepare('SELECT * FROM tv_channels WHERE id = ? AND enabled = 1')
        .get(channelId) as TvChannelRow | undefined;

      if (!channel) {
        return reply.code(404).send({ error: 'Channel not found or disabled' });
      }

      reply.hijack();
      reply.raw.writeHead(200, {
        'Content-Type': 'video/mp2t',
        'Cache-Control': 'no-cache, no-store',
        Connection: 'keep-alive',
        'Transfer-Encoding': 'chunked',
      });

      streamer.attachViewer(channel.id, reply.raw);
    },
  );

  // --- Xtream Codes API Compatibility (Xbox / Smart TV / IPTV Apps) ---
  const handlePlayerApi = async (req: FastifyRequest, reply: import('fastify').FastifyReply) => {
    const q = {
      ...((req.query as Record<string, string | undefined>) ?? {}),
      ...(req.body && typeof req.body === 'object' ? (req.body as Record<string, string | undefined>) : {}),
    };
    const username = q.username ?? '';
    const password = q.password ?? '';
    const action = q.action ?? '';

    if (!verifyXtreamAuth(db, username, password)) {
      return reply.code(200).send({ user_info: { auth: 0 } });
    }

    const baseUrl = resolveBaseUrl(req, config);
    if (!action) {
      return reply.send(
        buildXtreamAuthResponse({
          baseUrl,
          username,
          password,
          maxConnections: config.tunerCount,
          activeConnections: streamer.getTotalViewers(),
        }),
      );
    }

    if (action === 'get_live_categories') {
      return reply.send(getXtreamLiveCategories(db));
    }
    if (action === 'get_live_streams') {
      return reply.send(getXtreamLiveStreams(db, baseUrl, q.category_id));
    }
    if (action === 'get_short_epg') {
      const streamId = Number(q.stream_id);
      const limit = Number(q.limit) || 4;
      return reply.send(
        Number.isInteger(streamId) && streamId > 0
          ? getXtreamEpgListings(db, streamId, { limit })
          : { epg_listings: [] },
      );
    }
    if (action === 'get_simple_data_table') {
      const streamId = Number(q.stream_id);
      return reply.send(
        Number.isInteger(streamId) && streamId > 0
          ? getXtreamEpgListings(db, streamId, { limit: 48 })
          : { epg_listings: [] },
      );
    }
    if (
      action === 'get_vod_categories' ||
      action === 'get_vod_streams' ||
      action === 'get_series_categories' ||
      action === 'get_series'
    ) {
      return reply.send([]);
    }

    return reply.send([]);
  };

  app.get('/player_api.php', handlePlayerApi);
  app.post('/player_api.php', handlePlayerApi);

  app.get<{ Querystring: { username?: string; password?: string } }>('/xmltv.php', async (req, reply) => {
    if (!verifyXtreamAuth(db, req.query.username, req.query.password)) {
      return reply.code(401).send({ error: 'Invalid Xtream credentials' });
    }
    const baseUrl = resolveBaseUrl(req, config);
    const body = generateXmltv(db, baseUrl);
    reply.header('Content-Type', 'application/xml; charset=utf-8');
    return reply.send(body);
  });

  app.get<{ Querystring: { username?: string; password?: string } }>('/get.php', async (req, reply) => {
    if (!verifyXtreamAuth(db, req.query.username, req.query.password)) {
      return reply.code(401).send({ error: 'Invalid Xtream credentials' });
    }
    const baseUrl = resolveBaseUrl(req, config);
    const body = generateM3u(db, baseUrl);
    reply.header('Content-Type', 'audio/x-mpegurl; charset=utf-8');
    return reply.send(body);
  });

  // Xtream Live Stream endpoint (/live/:username/:password/:streamId.ts)
  app.head<{ Params: { username: string; password: string; streamFile: string } }>(
    '/live/:username/:password/:streamFile',
    async (req, reply) => {
      if (!verifyXtreamAuth(db, req.params.username, req.params.password)) {
        return reply.code(401).send();
      }
      const channelId = Number(req.params.streamFile.replace(/\.(ts|m3u8)$/i, ''));
      if (!Number.isInteger(channelId) || channelId <= 0) {
        return reply.code(400).send();
      }
      const channel = db
        .prepare('SELECT id FROM tv_channels WHERE id = ? AND enabled = 1')
        .get(channelId) as Pick<TvChannelRow, 'id'> | undefined;
      if (!channel) return reply.code(404).send();
      void streamer.prewarmChannel(channel.id).catch(() => {});
      reply.header('Content-Type', 'video/mp2t');
      reply.header('Cache-Control', 'no-cache, no-store');
      return reply.code(200).send();
    },
  );

  app.get<{ Params: { username: string; password: string; streamFile: string } }>(
    '/live/:username/:password/:streamFile',
    { exposeHeadRoute: false },
    async (req, reply) => {
      if (!verifyXtreamAuth(db, req.params.username, req.params.password)) {
        return reply.code(401).send({ error: 'Invalid Xtream credentials' });
      }
      const channelId = Number(req.params.streamFile.replace(/\.(ts|m3u8)$/i, ''));
      if (!Number.isInteger(channelId) || channelId <= 0) {
        return reply.code(400).send({ error: 'Invalid streamId' });
      }
      const channel = db
        .prepare('SELECT * FROM tv_channels WHERE id = ? AND enabled = 1')
        .get(channelId) as TvChannelRow | undefined;
      if (!channel) {
        return reply.code(404).send({ error: 'Channel not found or disabled' });
      }
      reply.hijack();
      reply.raw.writeHead(200, {
        'Content-Type': 'video/mp2t',
        'Cache-Control': 'no-cache, no-store',
        Connection: 'keep-alive',
        'Transfer-Encoding': 'chunked',
      });
      streamer.attachViewer(channel.id, reply.raw);
    },
  );
}
