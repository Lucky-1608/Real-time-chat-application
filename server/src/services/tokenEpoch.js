import env from '../config/env.js';
import Session from '../models/Session.js';

const REDIS_TOKEN_EPOCH_KEY = 'pulsechat:token_epoch';

let globalTokenEpoch = env.TOKEN_EPOCH || 0;

export function getGlobalTokenEpoch() {
  return globalTokenEpoch;
}

export function setGlobalTokenEpoch(epoch) {
  const num = Number(epoch);
  if (!Number.isInteger(num) || num < 0) {
    throw new Error('Token epoch must be a non-negative integer');
  }
  globalTokenEpoch = num;
  return globalTokenEpoch;
}

export function bumpGlobalTokenEpoch() {
  globalTokenEpoch += 1;
  return globalTokenEpoch;
}

export function resetGlobalTokenEpochForTests() {
  globalTokenEpoch = env.TOKEN_EPOCH || 0;
}

export async function syncTokenEpochFromRedis(redis) {
  if (!redis) return globalTokenEpoch;
  const raw = await redis.get(REDIS_TOKEN_EPOCH_KEY);
  const parsed = Number.parseInt(raw || '0', 10);
  if (Number.isInteger(parsed) && parsed > globalTokenEpoch) {
    globalTokenEpoch = parsed;
  }
  return globalTokenEpoch;
}

export async function revokeAllSessionsEverywhere({ redis, reason = 'emergency_rotation' } = {}) {
  const nextEpoch = bumpGlobalTokenEpoch();
  if (redis) {
    await redis.set(REDIS_TOKEN_EPOCH_KEY, String(nextEpoch));
  }
  const result = await Session.updateMany(
    { revokedAt: null },
    { $set: { revokedAt: new Date(), revokeReason: reason } }
  );
  return {
    epoch: nextEpoch,
    revokedSessions: result.modifiedCount || 0,
  };
}
