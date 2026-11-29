import env from '../config/env.js';
import { AppError } from '../middleware/errorHandler.js';
import { signEdDsaJwt, verifyEdDsaJwt } from '../middleware/auth.js';

export const STEP_UP_PURPOSES = [
  'api_key:create',
  'api_key:rotate',
  'passkey:register',
  'passkey:delete',
  '2fa:enable',
  '2fa:disable',
  'email:change',
  'password:change',
  'webhook:create',
  'account:delete',
  'account:export',
  'billing:manage',
  'workspace:transfer',
  'admin:action',
];

export function signStepUpToken({ userId, sid, purpose }) {
  if (!STEP_UP_PURPOSES.includes(purpose)) {
    throw new AppError(`Unsupported step-up purpose: ${purpose}`, 400);
  }
  return signEdDsaJwt(
    {
      sub: String(userId),
      sid: String(sid),
      purpose,
      type: 'step_up',
    },
    { expiresIn: '5m' }
  );
}

export function verifyStepUpToken(token, { expectedUserId, expectedSid, expectedPurpose }) {
  if (!token || typeof token !== 'string') {
    throw new AppError('Step-up authentication required', 403);
  }
  let payload;
  try {
    payload = verifyEdDsaJwt(token);
  } catch {
    throw new AppError('Invalid or expired step-up token', 403);
  }

  if (payload?.type !== 'step_up') {
    throw new AppError('Invalid step-up token type', 403);
  }
  if (expectedUserId && payload.sub !== String(expectedUserId)) {
    throw new AppError('Step-up user mismatch', 403);
  }
  if (expectedSid && payload.sid !== String(expectedSid)) {
    throw new AppError('Step-up session mismatch', 403);
  }
  if (expectedPurpose && payload.purpose !== expectedPurpose) {
    throw new AppError('Step-up purpose mismatch', 403);
  }
  return payload;
}

export function requireStepUp(purpose) {
  return (req, _res, next) => {
    const token = req.headers['x-step-up-token'];
    const enforced =
      env.STEP_UP_ENFORCE === 'true' || req.headers['x-step-up-enforce'] === 'true';

    if (!token) {
      if (enforced) {
        return next(new AppError(`Step-up authentication required for ${purpose}`, 403));
      }
      // Report-only / dual-accept rollout mode
      return next();
    }

    try {
      req.stepUp = verifyStepUpToken(token, {
        expectedUserId: req.user?.id,
        expectedSid: req.user?.sid,
        expectedPurpose: purpose,
      });
      return next();
    } catch (err) {
      return next(err);
    }
  };
}
