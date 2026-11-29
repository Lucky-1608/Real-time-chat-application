import env from '../config/env.js';
import { verifyLeastPrivilege } from '../services/leastPrivilegeCheck.js';

async function main() {
  const report = await verifyLeastPrivilege({
    appMongoUri: env.MONGO_URI,
    auditMongoUri: env.MONGO_AUDIT_URI || undefined,
    migrationMongoUri: env.MONGO_MIGRATION_URI || undefined,
    redisUrl: env.REDIS_SOCKET_URL || env.REDIS_URL || undefined,
  });
  console.log(JSON.stringify({ action: 'db:verify-least-privilege', status: 'ok', report }));
}

main().catch((err) => {
  console.error('[db:verify-least-privilege] FAILED:', err.message);
  process.exit(1);
});
