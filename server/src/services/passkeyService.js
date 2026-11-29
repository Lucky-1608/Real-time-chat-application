import crypto from 'node:crypto';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import env from '../config/env.js';

const memoryChallenges = new Map();

function pruneMemoryChallenges() {
  const now = Date.now();
  for (const [k, v] of memoryChallenges.entries()) {
    if (v.expiresAt <= now) memoryChallenges.delete(k);
  }
}

export async function storeChallenge(challenge, data, { ttlSeconds = 300, redis } = {}) {
  const payload = JSON.stringify({ ...data, createdAt: Date.now() });
  if (redis) {
    await redis.set(`cache:webauthn:${challenge}`, payload, 'EX', ttlSeconds);
    return;
  }
  pruneMemoryChallenges();
  memoryChallenges.set(challenge, {
    payload,
    expiresAt: Date.now() + ttlSeconds * 1000,
  });
}

export async function consumeChallenge(challenge, { redis } = {}) {
  if (!challenge || typeof challenge !== 'string') return null;
  if (redis) {
    const key = `cache:webauthn:${challenge}`;
    const raw = await redis.getdel(key).catch(async () => {
      const val = await redis.get(key);
      if (val) await redis.del(key);
      return val;
    });
    return raw ? JSON.parse(raw) : null;
  }
  pruneMemoryChallenges();
  const entry = memoryChallenges.get(challenge);
  if (!entry) return null;
  memoryChallenges.delete(challenge);
  if (entry.expiresAt <= Date.now()) return null;
  return JSON.parse(entry.payload);
}

/**
 * Detects cloned authenticators: if previous counter > 0 and the new counter
 * does not strictly increase, flag as suspected clone.
 * Authenticators that always report 0 (0 -> 0) are allowed per WebAuthn spec.
 */
export function detectPasskeyClone(previousCounter, newCounter) {
  const prev = Number(previousCounter || 0);
  const next = Number(newCounter || 0);
  if (prev > 0 && next <= prev) {
    return true;
  }
  return false;
}

export function getExpectedOrigins() {
  return String(env.WEBAUTHN_EXPECTED_ORIGINS || env.CLIENT_URL)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export async function createPasskeyRegistrationOptions(user, { rpID = env.WEBAUTHN_RP_ID, rpName = env.WEBAUTHN_RP_NAME } = {}) {
  const excludeCredentials = (user.passkeys || []).map((pk) => ({
    id: pk.credentialId,
    transports: pk.transports || [],
  }));

  const options = await generateRegistrationOptions({
    rpName,
    rpID,
    userName: user.username,
    userID: new TextEncoder().encode(user._id.toString()),
    attestationType: 'none',
    excludeCredentials,
    authenticatorSelection: {
      residentKey: 'required',
      requireResidentKey: true,
      userVerification: 'required',
    },
  });

  await storeChallenge(options.challenge, {
    type: 'registration',
    userId: user._id.toString(),
    rpID,
  });

  return options;
}

export async function verifyPasskeyRegistration({
  response,
  expectedChallenge,
  expectedOrigin = getExpectedOrigins(),
  expectedRPID = env.WEBAUTHN_RP_ID,
}) {
  return verifyRegistrationResponse({
    response,
    expectedChallenge,
    expectedOrigin,
    expectedRPID,
    requireUserVerification: true,
  });
}

export async function createPasskeyAuthenticationOptions({
  allowCredentials = [],
  rpID = env.WEBAUTHN_RP_ID,
  userId = null,
} = {}) {
  const options = await generateAuthenticationOptions({
    rpID,
    userVerification: 'required',
    allowCredentials: allowCredentials.map((pk) => ({
      id: pk.credentialId,
      transports: pk.transports || [],
    })),
  });

  await storeChallenge(options.challenge, {
    type: 'authentication',
    userId: userId ? String(userId) : null,
    rpID,
  });

  return options;
}

export async function verifyPasskeyAuthentication({
  passkey,
  response,
  expectedChallenge,
  expectedOrigin = getExpectedOrigins(),
  expectedRPID = env.WEBAUTHN_RP_ID,
}) {
  return verifyAuthenticationResponse({
    response,
    expectedChallenge,
    expectedOrigin,
    expectedRPID,
    requireUserVerification: true,
    credential: {
      id: passkey.credentialId,
      publicKey: Buffer.from(passkey.publicKey, 'base64url'),
      counter: passkey.counter || 0,
      transports: passkey.transports || [],
    },
  });
}

export function hashResetToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken)).digest('hex');
}
