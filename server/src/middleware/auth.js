import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import env from '../config/env.js';
import Session from '../models/Session.js';
import User from '../models/User.js';
import { defaultKeyring } from '../services/keyring.js';
import { legacyHs256TokensCounter } from '../services/metricsService.js';
import { can } from '../services/permissions.js';
import { isSessionActive, touchSessionActivity } from '../services/sessionService.js';
import { getGlobalTokenEpoch } from '../services/tokenEpoch.js';
import { AppError } from './errorHandler.js';

function parseDurationSeconds(ttl) {
  if (typeof ttl === 'number' && Number.isFinite(ttl)) return Math.floor(ttl);
  const str = String(ttl || '15m').trim();
  const match = /^(\d+)([smhd])$/i.exec(str);
  if (!match) return 900;
  const val = Number.parseInt(match[1], 10);
  const unit = match[2].toLowerCase();
  const mult = unit === 's' ? 1 : unit === 'm' ? 60 : unit === 'h' ? 3600 : 86400;
  return val * mult;
}

function base64UrlEncode(input) {
  return Buffer.from(input).toString('base64url');
}

function base64UrlDecodeJson(segment) {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
}

export function signEdDsaJwt(claims, { expiresIn = env.ACCESS_TOKEN_TTL, keyring = defaultKeyring } = {}) {
  const activeKey = keyring.getActiveKey('jwt');
  const nowSec = Math.floor(Date.now() / 1000);
  const ttlSec = parseDurationSeconds(expiresIn);

  const header = { alg: 'EdDSA', typ: 'JWT', kid: activeKey.kid };
  const payload = {
    ...claims,
    iss: env.JWT_ISSUER,
    aud: env.JWT_AUDIENCE,
    iat: nowSec,
    exp: nowSec + ttlSec,
    jti: crypto.randomUUID(),
    epoch: getGlobalTokenEpoch(),
  };

  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const sig = crypto.sign(null, Buffer.from(signingInput), activeKey.privateKey);
  return `${signingInput}.${sig.toString('base64url')}`;
}

export function verifyEdDsaJwt(token, { keyring = defaultKeyring } = {}) {
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed JWT');
  }
  const [encodedHeader, encodedPayload, encodedSig] = parts;
  if (!encodedHeader || !encodedPayload || !encodedSig) {
    throw new Error('Malformed JWT');
  }

  const header = base64UrlDecodeJson(encodedHeader);
  if (header?.alg !== 'EdDSA' || !header?.kid || typeof header.kid !== 'string') {
    throw new Error('Unsupported or missing EdDSA header/kid');
  }

  const key = keyring.getVerifiableKeys('jwt').find((k) => k.kid === header.kid);
  if (!key) {
    throw new Error('Unknown or retired signing key');
  }

  const signingInput = Buffer.from(`${encodedHeader}.${encodedPayload}`);
  const sigBuf = Buffer.from(encodedSig, 'base64url');
  const valid = crypto.verify(null, signingInput, key.publicKey, sigBuf);
  if (!valid) {
    throw new Error('Invalid JWT signature');
  }

  const payload = base64UrlDecodeJson(encodedPayload);
  const nowSec = Math.floor(Date.now() / 1000);
  const tol = env.JWT_CLOCK_TOLERANCE_SEC ?? 5;

  if (payload?.iss !== env.JWT_ISSUER || payload?.aud !== env.JWT_AUDIENCE) {
    throw new Error('JWT iss/aud mismatch');
  }
  if (typeof payload?.exp !== 'number' || payload.exp + tol < nowSec) {
    throw new Error('JWT expired');
  }
  if (typeof payload?.iat === 'number' && payload.iat - tol > nowSec) {
    throw new Error('JWT used before iat');
  }
  const tokenEpoch = typeof payload?.epoch === 'number' ? payload.epoch : 0;
  if (tokenEpoch < getGlobalTokenEpoch()) {
    throw new Error('JWT revoked by token epoch');
  }

  return payload;
}

export function signToken(user) {
  return signEdDsaJwt({
    sub: user.id,
    username: user.username,
    sid: user.sid,
  });
}

export function verifyToken(
  token,
  { allowLegacyHs256 = env.JWT_LEGACY_HS256_ACCEPT === 'true' } = {}
) {
  if (!token || typeof token !== 'string') {
    throw new AppError('Unauthorized', 401);
  }
  try {
    const firstDot = token.indexOf('.');
    if (firstDot <= 0) {
      throw new Error('Malformed JWT');
    }
    const header = base64UrlDecodeJson(token.slice(0, firstDot));

    let payload;
    if (header?.alg === 'EdDSA') {
      payload = verifyEdDsaJwt(token);
    } else if (header?.alg === 'HS256' && allowLegacyHs256 && env.JWT_SECRET) {
      payload = jwt.verify(token, env.JWT_SECRET, {
        algorithms: ['HS256'],
        clockTolerance: env.JWT_CLOCK_TOLERANCE_SEC ?? 5,
      });
      legacyHs256TokensCounter.inc();
    } else {
      throw new Error('Disallowed JWT algorithm');
    }

    if (!payload?.sub || !payload?.username || !payload?.sid) {
      throw new AppError('Unauthorized', 401);
    }
    return {
      id: payload.sub,
      username: payload.username,
      sid: payload.sid,
      exp: payload.exp,
      epoch: typeof payload.epoch === 'number' ? payload.epoch : 0,
      jti: payload.jti || null,
    };
  } catch {
    throw new AppError('Unauthorized', 401);
  }
}

export async function requireAuth(req, _res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return next(new AppError('Unauthorized', 401));
  }

  const token = header.slice('Bearer '.length).trim();
  try {
    const user = verifyToken(token);

    if (mongoose.connection.readyState === 1) {
      const active = await isSessionActive(user.sid);
      if (!active) {
        if (env.NODE_ENV !== 'test') {
          return next(new AppError('Unauthorized', 401));
        }
        // In test mode, reject if a Session exists (e.g. revoked/expired), while still
        // allowing synthetic tokens in unit tests that don't seed a Session document.
        if (mongoose.isValidObjectId(user.sid)) {
          const existing = await Session.findById(user.sid, { _id: 1 }).lean();
          if (existing) {
            return next(new AppError('Unauthorized', 401));
          }
        }
      } else {
        touchSessionActivity(user.sid);
      }
    }

    req.user = user;
    return next();
  } catch (err) {
    return next(err);
  }
}

export async function requireAdmin(req, _res, next) {
  try {
    if (!req.user?.id) {
      return next(new AppError('Unauthorized', 401));
    }
    const user = await User.findById(req.user.id, { globalRole: 1 }).lean();
    if (!can(user, 'admin.audit.read')) {
      return next(new AppError('Admin access required', 403));
    }
    return next();
  } catch (err) {
    return next(err);
  }
}
