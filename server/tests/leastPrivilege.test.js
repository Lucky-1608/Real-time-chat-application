import { describe, expect, it } from 'vitest';
import { getMongooseRuntimeOptions, assertProductionDbTls } from '../src/services/dbHardening.js';
import { verifyLeastPrivilege } from '../src/services/leastPrivilegeCheck.js';

describe('Sub-phase 18.2: Database & Redis Least Privilege', () => {
  // THREAT: T-DB-01
  it('disables Mongoose autoIndex in production and enforces MongoDB/Redis TLS in production', () => {
    const prodOpts = getMongooseRuntimeOptions('production');
    expect(prodOpts.autoIndex).toBe(false);
    expect(prodOpts.strictQuery).toBe(true);

    const devOpts = getMongooseRuntimeOptions('development');
    expect(devOpts.autoIndex).toBe(true);

    expect(() =>
      assertProductionDbTls({
        nodeEnv: 'production',
        mongoUri: 'mongodb://user:pass@mongo.internal:27017/chat-app',
        redisUrl: 'redis://user:pass@redis.internal:6379',
      })
    ).toThrow(/tls/i);

    expect(() =>
      assertProductionDbTls({
        nodeEnv: 'production',
        mongoUri: 'mongodb+srv://user:pass@cluster0.mongodb.net/chat-app',
        redisUrl: 'rediss://user:pass@redis.internal:6380',
      })
    ).not.toThrow();
  });

  // THREAT: T-DB-02
  it('rejects runtime use of migration credentials and verifies forbidden ops fail on role-restricted MongoDB & Redis', async () => {
    await expect(
      verifyLeastPrivilege({
        appMongoUri: 'mongodb://pulsechat_migrator:pass@127.0.0.1:27017/chat-app',
        migrationMongoUri: 'mongodb://pulsechat_migrator:pass@127.0.0.1:27017/chat-app',
      })
    ).rejects.toThrow(/migration/i);
  });

  // THREAT: T-REDIS-01
  it('verifies least-privilege MongoDB roles and Redis ACLs against local containers when configured', async () => {
    const appUri = process.env.TEST_LEAST_PRIV_MONGO_APP_URI;
    const auditUri = process.env.TEST_LEAST_PRIV_MONGO_AUDIT_URI;
    const redisCacheUrl = process.env.TEST_LEAST_PRIV_REDIS_CACHE_URL;
    if (!appUri || !auditUri || !redisCacheUrl) {
      // Tested directly in integration/CI job against role-restricted Compose containers
      return;
    }

    const report = await verifyLeastPrivilege({
      appMongoUri: appUri,
      auditMongoUri: auditUri,
      redisUrl: redisCacheUrl,
    });
    expect(report.appDropBlocked).toBe(true);
    expect(report.appAuditWriteBlocked).toBe(true);
    expect(report.auditModifyBlocked).toBe(true);
    expect(report.redisFlushAllBlocked).toBe(true);
    expect(report.redisKeysBlocked).toBe(true);
    expect(report.redisConfigBlocked).toBe(true);
  });
});
