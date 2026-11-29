export function getMongooseRuntimeOptions(nodeEnv = process.env.NODE_ENV) {
  const isProd = nodeEnv === 'production';
  return {
    strictQuery: true,
    autoIndex: !isProd,
    autoCreate: !isProd,
  };
}

export function assertProductionDbTls({
  nodeEnv = process.env.NODE_ENV,
  mongoUri = '',
  redisUrl = '',
  allowInsecureLocalDb = false,
} = {}) {
  if (nodeEnv !== 'production' || allowInsecureLocalDb) return;

  if (mongoUri) {
    const hasMongoTls =
      mongoUri.startsWith('mongodb+srv://') ||
      /[?&](tls|ssl)=true/i.test(mongoUri);
    if (!hasMongoTls) {
      throw new Error(
        'Production boot refused: MONGO_URI must enforce TLS (mongodb+srv:// or ?tls=true).'
      );
    }
  }

  if (redisUrl && !redisUrl.startsWith('rediss://')) {
    throw new Error(
      'Production boot refused: REDIS_URL must use rediss:// (TLS) in production.'
    );
  }
}
