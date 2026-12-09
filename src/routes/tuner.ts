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
  // M3U Playlist (Jellyfin / IPTV)
  app.get('/playlist.m3u', async (req, reply) => {
    const baseUrl = resolveBaseUrl(req, config);
    const body = generateM3u(db, baseUrl);
    reply.header('Content-Type', 'audio/x-mpegurl; charset=utf-8');
    return reply.send(body);
  });

  // XMLTV 24-hour EPG (Jellyfin & Plex)
  app.get('/epg.xml', async (_req, reply) => {
    const body = generateXmltv(db);
    reply.header('Content-Type', 'application/xml; charset=utf-8');
    return reply.send(body);
  });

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

  // Lazy On-Demand Stream Proxy (MPEG-TS)
  app.get<{ Params: { channelId: string } }>('/stream/:channelId', async (req, reply) => {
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
  });
}
