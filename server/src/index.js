import http from 'node:http';
import mongoose from 'mongoose';
import Redis from 'ioredis';
import { createAdapter } from '@socket.io/redis-adapter';
import env from './config/env.js';
import app from './app.js';
import { attachSockets } from './sockets/index.js';
import { defaultStorageService } from './services/storage.js';
import { createClamdScanner, createScanWorker } from './services/scanWorker.js';
import { createSchedulerService } from './services/schedulerService.js';
import { closeAuditConnection, initAuditConnection } from './services/auditService.js';
import { getMongooseRuntimeOptions } from './services/dbHardening.js';
import { verifyLeastPrivilege } from './services/leastPrivilegeCheck.js';

async function startServer() {
  const mongooseOpts = getMongooseRuntimeOptions(env.NODE_ENV);
  mongoose.set('strictQuery', mongooseOpts.strictQuery);
  mongoose.set('autoIndex', mongooseOpts.autoIndex);
  mongoose.set('autoCreate', mongooseOpts.autoCreate);

  await mongoose.connect(env.MONGO_URI);
  console.log('[db] Connected to MongoDB');

  if (env.MONGO_AUDIT_URI) {
    await initAuditConnection(env.MONGO_AUDIT_URI);
    console.log('[db] Connected separate append-only audit pool');
  }

  const socketRedisUrl = env.REDIS_SOCKET_URL || env.REDIS_URL;
  if (env.NODE_ENV !== 'production' && env.LEAST_PRIVILEGE_SELF_CHECK === 'true') {
    await verifyLeastPrivilege({
      appMongoUri: env.MONGO_URI,
      auditMongoUri: env.MONGO_AUDIT_URI || undefined,
      migrationMongoUri: env.MONGO_MIGRATION_URI || undefined,
      redisUrl: socketRedisUrl || undefined,
    });
    console.log('[security] DB & Redis least-privilege self-check passed');
  }

  let adapter;
  let pubClient;
  let subClient;
  if (socketRedisUrl) {
    pubClient = new Redis(socketRedisUrl);
    subClient = pubClient.duplicate();
    adapter = createAdapter(pubClient, subClient);
    console.log('[redis] Socket.io Redis adapter enabled');
  }

  // Share one HTTP server between Express and Socket.io on a single port.
  const httpServer = http.createServer(app);
  const io = attachSockets(httpServer, app, { adapter });

  const scheduler = createSchedulerService({
    io,
    presence: app.locals.presence,
    storageService: defaultStorageService,
  });
  scheduler.start();

  let scanWorker = null;
  if (defaultStorageService.isConfigured() && env.CLAMD_HOST) {
    const scanner = await createClamdScanner({ host: env.CLAMD_HOST, port: env.CLAMD_PORT });
    scanWorker = createScanWorker({
      storageService: defaultStorageService,
      scanner,
      io,
      pollIntervalMs: env.SCAN_POLL_INTERVAL_MS,
    });
    scanWorker.start();
    console.log(`[scanWorker] Polling quarantine uploads via clamd (${env.CLAMD_HOST}:${env.CLAMD_PORT})`);
  }

  httpServer.listen(env.PORT, () => {
    console.log(`[server] Listening on port ${env.PORT} (${env.NODE_ENV})`);
  });

  const shutdown = async (signal) => {
    console.log(`[server] ${signal} received, draining sockets and shutting down...`);
    io.emit('server:draining', { message: 'Server is restarting, please reconnect shortly.' });
    scheduler.stop();
    scanWorker?.stop();
    io.disconnectSockets(false);
    httpServer.close(async () => {
      await closeAuditConnection();
      await mongoose.connection.close();
      await Promise.allSettled([pubClient?.quit(), subClient?.quit()]);
      process.exit(0);
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

startServer().catch((err) => {
  console.error('[server] Fatal startup error:', err);
  process.exit(1);
});
