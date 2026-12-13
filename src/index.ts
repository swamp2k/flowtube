import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { loadConfig, type AppConfig } from './config.js';
import { openDatabase, type DB } from './db/index.js';
import { StreamManager, type StreamerDeps } from './services/streamer.js';
import { registerTunerRoutes } from './routes/tuner.js';
import { registerApiRoutes } from './routes/api.js';
import { pollAllSources } from './services/youtube.js';
import { rebuildAllSchedules } from './services/scheduler.js';
import { isRatingsReviewDue, runDirectorRatingsReview } from './services/ratingsReview.js';
import { isOvernightScoutDue, runOvernightScoutCheck } from './services/director.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface BuiltServer {
  app: FastifyInstance;
  db: DB;
  streamer: StreamManager;
  config: AppConfig;
}

export async function buildServer(options?: {
  config?: Partial<AppConfig>;
  streamerDeps?: StreamerDeps;
  logger?: boolean;
}): Promise<BuiltServer> {
  const config: AppConfig = { ...loadConfig(), ...(options?.config ?? {}) };
  const db = openDatabase(config.dbPath);
  const streamer = new StreamManager(db, options?.streamerDeps);

  const app = Fastify({ logger: options?.logger ?? true });

  await app.register(cors, { origin: true });
  await app.register(multipart);

  registerTunerRoutes(app, db, config, streamer);
  registerApiRoutes(app, db, streamer, config);

  // Serve built React Web UI if present
  const webDist = path.resolve(__dirname, '../web/dist');
  if (fs.existsSync(webDist)) {
    await app.register(fastifyStatic, {
      root: webDist,
      prefix: '/',
      wildcard: false,
    });

    app.setNotFoundHandler((req, reply) => {
      if (
        req.url.startsWith('/api/') ||
        req.url.startsWith('/stream/') ||
        req.url.startsWith('/art/') ||
        req.url === '/playlist.m3u' ||
        req.url === '/epg.xml'
      ) {
        return reply.code(404).send({ error: 'Not found' });
      }
      return reply.sendFile('index.html');
    });
  }

  return { app, db, streamer, config };
}

async function main(): Promise<void> {
  const { app, db, streamer, config } = await buildServer();

  // Detect NVIDIA NVENC / VAAPI hardware transcoding capabilities at startup
  const hw = await streamer.initHardware();
  app.log.info({ hw }, 'Hardware transcoding probe complete');

  // Ensure initial EPG schedule exists if channels & videos are already present
  const existingSlots = (
    db.prepare('SELECT COUNT(*) as c FROM schedule_slots').get() as { c: number }
  ).c;
  if (existingSlots === 0) {
    await rebuildAllSchedules(db, { horizonHours: config.scheduleHorizonHours });
  }

  // Background URL pre-resolver for fast (<1.5s) channel surfing
  streamer.startBackgroundPrewarmer(90_000);

  // Periodic RSS polling & rolling EPG refresh
  const pollMs = Math.max(10, config.pollIntervalMinutes) * 60 * 1000;
  const pollTimer = setInterval(async () => {
    try {
      const pollRes = await pollAllSources(db, fetch, { respectTempoCadence: true });
      app.log.info({ pollRes }, 'Scheduled RSS poll complete');
      await rebuildAllSchedules(db, {
        preserveCurrentSlot: true,
        horizonHours: config.scheduleHorizonHours,
      });
    } catch (err) {
      app.log.error(err, 'Scheduled RSS poll failed');
    }
  }, pollMs);

  // Hourly check for the 14-day Director Ratings Memo & gentle overnight channel re-scout
  const reviewCheckTimer = setInterval(async () => {
    try {
      if (isRatingsReviewDue(db)) {
        const reviewRes = await runDirectorRatingsReview(db, {
          scheduled: true,
          fallbackPublicUrl: config.hostUrl || `http://localhost:${config.port}`,
        });
        app.log.info({ ok: reviewRes.ok }, '14-day Director Ratings Review complete');
      }
    } catch (err) {
      app.log.error(err, '14-day Director Ratings Review failed');
    }

    try {
      if (isOvernightScoutDue(db)) {
        const scoutRes = await runOvernightScoutCheck(db);
        app.log.info({ scoutRes }, 'Overnight channel re-scout check complete');
      }
    } catch (err) {
      app.log.error(err, 'Overnight channel re-scout failed');
    }
  }, 60 * 60 * 1000);

  const shutdown = async () => {
    clearInterval(pollTimer);
    clearInterval(reviewCheckTimer);
    streamer.stopAll();
    await app.close();
    db.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  await app.listen({ host: config.host, port: config.port });
  app.log.info(`FlowTube listening on http://${config.host}:${config.port}`);
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
