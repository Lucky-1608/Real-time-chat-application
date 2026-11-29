import mongoose from 'mongoose';
import Redis from 'ioredis';

function isMigrationCredential(uri) {
  if (!uri) return false;
  return /pulsechat_migrator/i.test(uri);
}

/**
 * Connects with application/audit/Redis credentials and asserts that
 * forbidden operations fail as required by least-privilege DB & Redis policies.
 */
export async function verifyLeastPrivilege({
  appMongoUri,
  auditMongoUri,
  migrationMongoUri,
  redisUrl,
} = {}) {
  if (migrationMongoUri && appMongoUri && appMongoUri === migrationMongoUri) {
    throw new Error('Runtime MONGO_URI must not match MONGO_MIGRATION_URI');
  }
  if (isMigrationCredential(appMongoUri)) {
    throw new Error('Runtime MONGO_URI must not use migration user credentials');
  }

  const report = {
    appDropBlocked: false,
    appAuditWriteBlocked: false,
    auditModifyBlocked: false,
    redisFlushAllBlocked: false,
    redisKeysBlocked: false,
    redisConfigBlocked: false,
  };

  if (appMongoUri) {
    const appConn = await mongoose.createConnection(appMongoUri).asPromise();
    try {
      try {
        await appConn.db.dropCollection('users');
        throw new Error('SECURITY FAILURE: app user was able to dropCollection("users")');
      } catch (err) {
        if (err.message.startsWith('SECURITY FAILURE')) throw err;
        report.appDropBlocked = true;
      }

      try {
        await appConn.db.collection('auditevents').insertOne({ action: 'tamper.test', at: new Date() });
        throw new Error('SECURITY FAILURE: app user was able to write to auditevents');
      } catch (err) {
        if (err.message.startsWith('SECURITY FAILURE')) throw err;
        report.appAuditWriteBlocked = true;
      }
    } finally {
      await appConn.close();
    }
  }

  if (auditMongoUri) {
    const auditConn = await mongoose.createConnection(auditMongoUri).asPromise();
    try {
      try {
        await auditConn.db.collection('auditevents').deleteMany({ action: '__nonexistent__' });
        throw new Error('SECURITY FAILURE: audit user was able to deleteMany on auditevents');
      } catch (err) {
        if (err.message.startsWith('SECURITY FAILURE')) throw err;
        report.auditModifyBlocked = true;
      }
    } finally {
      await auditConn.close();
    }
  }

  if (redisUrl) {
    const redis = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1 });
    await redis.connect();
    try {
      for (const [key, args] of [
        ['redisFlushAllBlocked', ['FLUSHALL']],
        ['redisKeysBlocked', ['KEYS', '*']],
        ['redisConfigBlocked', ['CONFIG', 'GET', 'maxmemory']],
      ]) {
        try {
          await redis.call(...args);
          throw new Error(`SECURITY FAILURE: Redis user was able to execute ${args[0]}`);
        } catch (err) {
          if (err.message.startsWith('SECURITY FAILURE')) throw err;
          report[key] = true;
        }
      }
    } finally {
      await redis.quit();
    }
  }

  return report;
}
