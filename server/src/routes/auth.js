import crypto from 'node:crypto';
import { Router } from 'express';
import User from '../models/User.js';
import env from '../config/env.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import {
  changePasswordSchema,
  registerSchema,
  loginSchema,
  twoFactorCodeSchema,
  twoFactorDisableSchema,
  twoFactorVerifySchema,
} from '../utils/validators.js';
import { AppError } from '../middleware/errorHandler.js';
import { requireAuth, signToken } from '../middleware/auth.js';
import { issueCsrfToken, requireCsrf } from '../middleware/csrf.js';
import { addUserToGeneralRoom } from '../services/roomMigration.js';
import { defaultPasswordService, getBackoffSeconds } from '../services/passwordService.js';
import {
  consumeChallenge,
  createPasskeyAuthenticationOptions,
  createPasskeyRegistrationOptions,
  detectPasskeyClone,
  hashResetToken,
  verifyPasskeyAuthentication,
  verifyPasskeyRegistration,
} from '../services/passkeyService.js';
import { requireStepUp, signStepUpToken } from '../services/stepUpService.js';
import { decryptField, encryptField } from '../services/cryptoService.js';
import { getCookieNames, readRefreshCookie } from '../services/cookiePolicy.js';
import { audit } from '../services/auditService.js';
import {
  consumeRecoveryCode,
  generateRecoveryCodes,
  generateTotpSetup,
  signMfaPendingToken,
  verifyMfaPendingToken,
  verifyTotpWithReplayCheck,
} from '../services/twoFactorService.js';
import {
  createSession,
  listUserSessions,
  revokeAllUserSessions,
  revokeSessionByToken,
  revokeUserSessionById,
  rotateRefreshToken,
} from '../services/sessionService.js';

const REFRESH_COOKIE_NAME = 'refreshToken';

function getCookieOptions() {
  const isProd = env.NODE_ENV === 'production';
  // Cross-site client (Vercel/Netlify) + API (Render/Railway) requires SameSite=None; Secure in production.
  // Local http://localhost dev/test uses SameSite=Lax without Secure so cookies work over plain HTTP.
  const sameSite = env.COOKIE_SAME_SITE || (isProd ? 'none' : 'lax');
  return {
    httpOnly: true,
    secure: isProd || sameSite === 'none',
    sameSite,
    path: '/api/auth',
    maxAge: env.REFRESH_TOKEN_TTL_DAYS * 86_400_000,
  };
}

function setRefreshCookie(res, rawToken) {
  const { refresh } = getCookieNames();
  res.cookie(refresh, rawToken, getCookieOptions());
}

function clearRefreshCookie(res) {
  const opts = getCookieOptions();
  const { refresh } = getCookieNames();
  for (const name of new Set([REFRESH_COOKIE_NAME, refresh])) {
    res.clearCookie(name, {
      httpOnly: opts.httpOnly,
      secure: opts.secure,
      sameSite: opts.sameSite,
      path: opts.path,
    });
  }
}

function disconnectSessionSockets(io, sessionIds, reason = 'Session revoked') {
  if (!io || !Array.isArray(sessionIds)) return;
  for (const sid of sessionIds) {
    io.to(`session:${sid}`).emit('session:revoked', { reason });
    io.in(`session:${sid}`).disconnectSockets(true);
  }
}

export function createAuthRouter({
  rateLimiter,
  apiRateLimiter,
  passwordService = defaultPasswordService,
} = {}) {
  const router = Router();
  const authLimiter = rateLimiter || ((_req, _res, next) => next());
  const generalLimiter = apiRateLimiter || authLimiter;

  router.use(generalLimiter);

  router.get('/csrf', generalLimiter, (_req, res) => {
    const csrfToken = issueCsrfToken(res);
    res.status(200).json({ csrfToken });
  });

  // Trade-off: In a public chat app usernames are visible in rooms, so registration
  // returns 409 when a username is taken; timing is kept consistent via argon2id hashing only after check.
  router.post(
    '/register',
    authLimiter,
    asyncHandler(async (req, res) => {
      const parsed = registerSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(parsed.error.issues[0]?.message || 'Invalid registration data', 400);
      }

      const { username, password } = parsed.data;
      const usernameLower = username.toLowerCase();

      const existing = await User.findOne({ usernameLower: { $eq: usernameLower } }).lean();
      if (existing) {
        throw new AppError('Username is already taken', 409);
      }

      await passwordService.ensureNotBreached(password);

      const passwordHash = await passwordService.hashPassword(password);
      const user = await User.create({
        username,
        usernameLower,
        passwordHash,
      });

      await addUserToGeneralRoom(user._id);

      const serializedUser = user.toJSON();
      const { session, rawRefreshToken } = await createSession({
        userId: serializedUser.id,
        userAgent: req.headers['user-agent'],
        ip: req.ip,
      });

      const token = signToken({ ...serializedUser, sid: session._id.toString() });
      setRefreshCookie(res, rawRefreshToken);

      await audit('auth.register', {
        actor: serializedUser.id,
        targetType: 'user',
        targetId: serializedUser.id,
        ip: req.ip,
        userAgent: req.headers['user-agent'],
        requestId: req.id,
      });

      res.status(201).json({
        token,
        user: serializedUser,
      });
    })
  );

  router.post(
    '/login',
    authLimiter,
    asyncHandler(async (req, res) => {
      const parsed = loginSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(parsed.error.issues[0]?.message || 'Invalid login data', 400);
      }

      const { username, password } = parsed.data;
      const usernameLower = username.toLowerCase();

      const user = await User.findOne({ usernameLower: { $eq: usernameLower } });

      if (!user || user.isSystem) {
        // Constant-time defense: run a full argon2 verification against a dummy hash
        // so response timing does not reveal whether a username exists (or is a system bot).
        await passwordService.verifyDummyPassword(password);
        await audit('auth.login.failure', {
          targetType: 'user',
          ip: req.ip,
          userAgent: req.headers['user-agent'],
          requestId: req.id,
          metadata: { reason: 'invalid_credentials' },
        });
        throw new AppError('Invalid username or password', 401);
      }

      const now = Date.now();
      // Exponential delay instead of a permanent hard lock: prevents an attacker from
      // permanently locking out a victim (lockout-DoS) while slowing brute-force across IPs.
      if (user.loginLockedUntil && user.loginLockedUntil.getTime() > now) {
        await passwordService.verifyDummyPassword(password);
        const retryAfterSec = Math.max(
          1,
          Math.ceil((user.loginLockedUntil.getTime() - now) / 1000)
        );
        res.set('Retry-After', String(retryAfterSec));
        await audit('auth.login.failure', {
          actor: user._id,
          targetType: 'user',
          targetId: user._id.toString(),
          ip: req.ip,
          userAgent: req.headers['user-agent'],
          requestId: req.id,
          metadata: { reason: 'account_locked' },
        });
        throw new AppError('Invalid username or password', 401);
      }

      if (!user.passwordHash) {
        await passwordService.verifyDummyPassword(password);
        throw new AppError('Invalid username or password', 401);
      }

      const { valid, needsRehash } = await passwordService.verifyPassword(
        password,
        user.passwordHash
      );

      if (!valid) {
        user.failedLoginAttempts = (user.failedLoginAttempts || 0) + 1;
        const backoffSec = getBackoffSeconds(user.failedLoginAttempts);
        if (backoffSec > 0) {
          user.loginLockedUntil = new Date(now + backoffSec * 1000);
          res.set('Retry-After', String(backoffSec));
        }
        await user.save();
        await audit('auth.login.failure', {
          actor: user._id,
          targetType: 'user',
          targetId: user._id.toString(),
          ip: req.ip,
          userAgent: req.headers['user-agent'],
          requestId: req.id,
          metadata: { reason: 'invalid_credentials', attempts: user.failedLoginAttempts },
        });
        throw new AppError('Invalid username or password', 401);
      }

      // Reset failure counters and transparently upgrade legacy bcrypt hashes to argon2id.
      let dirty = false;
      if (user.failedLoginAttempts > 0 || user.loginLockedUntil) {
        user.failedLoginAttempts = 0;
        user.loginLockedUntil = null;
        dirty = true;
      }
      if (needsRehash) {
        user.passwordHash = await passwordService.hashPassword(password);
        dirty = true;
      }
      if (dirty) {
        await user.save();
      }

      const serializedUser = user.toJSON();

      // If 2FA is enabled, return a short-lived single-purpose pending token instead of a session.
      if (user.twoFactorEnabled) {
        return res.status(200).json({
          mfaRequired: true,
          mfaToken: signMfaPendingToken(serializedUser.id),
        });
      }

      const { session, rawRefreshToken } = await createSession({
        userId: serializedUser.id,
        userAgent: req.headers['user-agent'],
        ip: req.ip,
      });

      const token = signToken({ ...serializedUser, sid: session._id.toString() });
      setRefreshCookie(res, rawRefreshToken);

      await audit('auth.login.success', {
        actor: serializedUser.id,
        targetType: 'session',
        targetId: session._id.toString(),
        ip: req.ip,
        userAgent: req.headers['user-agent'],
        requestId: req.id,
      });

      res.status(200).json({
        token,
        user: serializedUser,
      });
    })
  );

  router.post(
    '/2fa/setup',
    generalLimiter,
    requireAuth,
    asyncHandler(async (req, res) => {
      const user = await User.findOne({ _id: { $eq: req.user.id } });
      if (!user) throw new AppError('Unauthorized', 401);

      const { secret, otpauthUri, qrDataUrl } = await generateTotpSetup(user.username);
      user.twoFactorPendingSecretEnc = encryptField(secret);
      await user.save();

      res.status(200).json({ otpauthUri, qrDataUrl, secret });
    })
  );

  router.post(
    '/2fa/enable',
    generalLimiter,
    requireAuth,
    requireStepUp('2fa:enable'),
    asyncHandler(async (req, res) => {
      const parsed = twoFactorCodeSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(parsed.error.issues[0]?.message || 'Invalid code', 400);
      }

      const user = await User.findOne({ _id: { $eq: req.user.id } });
      if (!user || !user.twoFactorPendingSecretEnc) {
        throw new AppError('Start 2FA setup first', 400);
      }

      const secret = decryptField(user.twoFactorPendingSecretEnc);
      const check = verifyTotpWithReplayCheck(secret, parsed.data.code, null);
      if (!check.valid) {
        throw new AppError('Invalid verification code', 400);
      }

      const { plaintextCodes, hashedEntries } = generateRecoveryCodes();
      user.twoFactorEnabled = true;
      user.twoFactorSecretEnc = user.twoFactorPendingSecretEnc;
      user.twoFactorPendingSecretEnc = null;
      user.twoFactorLastStep = check.step;
      user.recoveryCodeHashes = hashedEntries;
      await user.save();

      const revokedIds = await revokeAllUserSessions(req.user.id, '2fa_enabled', {
        exceptSessionId: req.user.sid,
      });
      disconnectSessionSockets(req.app.locals.io, revokedIds, 'Two-factor authentication enabled');
      await audit('auth.2fa.enable', {
        actor: req.user.id,
        targetType: 'user',
        targetId: req.user.id,
        ip: req.ip,
        userAgent: req.headers['user-agent'],
        requestId: req.id,
      });

      res.status(200).json({ ok: true, recoveryCodes: plaintextCodes });
    })
  );

  router.post(
    '/2fa/verify',
    authLimiter,
    asyncHandler(async (req, res) => {
      const parsed = twoFactorVerifySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(parsed.error.issues[0]?.message || 'Invalid MFA payload', 400);
      }

      const { mfaToken, code, recoveryCode } = parsed.data;
      const { userId } = verifyMfaPendingToken(mfaToken);
      const user = await User.findOne({ _id: { $eq: userId } });
      if (!user || !user.twoFactorEnabled || !user.twoFactorSecretEnc) {
        throw new AppError('Invalid or expired MFA session', 401);
      }

      const now = Date.now();
      if (user.loginLockedUntil && user.loginLockedUntil.getTime() > now) {
        const retryAfterSec = Math.max(
          1,
          Math.ceil((user.loginLockedUntil.getTime() - now) / 1000)
        );
        res.set('Retry-After', String(retryAfterSec));
        throw new AppError('Invalid verification code', 401);
      }

      let verified = false;
      let acceptedStep = null;

      if (code) {
        const secret = decryptField(user.twoFactorSecretEnc);
        const check = verifyTotpWithReplayCheck(secret, code, user.twoFactorLastStep);
        if (check.valid) {
          verified = true;
          acceptedStep = check.step;
        }
      } else if (recoveryCode) {
        verified = await consumeRecoveryCode(user._id, recoveryCode);
        if (verified) {
          await audit('auth.2fa.recovery_used', {
            actor: user._id,
            targetType: 'user',
            targetId: user._id.toString(),
            ip: req.ip,
            userAgent: req.headers['user-agent'],
            requestId: req.id,
          });
        }
      }

      if (!verified) {
        user.failedLoginAttempts = (user.failedLoginAttempts || 0) + 1;
        const backoffSec = getBackoffSeconds(user.failedLoginAttempts);
        if (backoffSec > 0) {
          user.loginLockedUntil = new Date(now + backoffSec * 1000);
          res.set('Retry-After', String(backoffSec));
        }
        await user.save();
        await audit('auth.login.failure', {
          actor: user._id,
          targetType: 'user',
          targetId: user._id.toString(),
          ip: req.ip,
          userAgent: req.headers['user-agent'],
          requestId: req.id,
          metadata: { reason: 'invalid_mfa' },
        });
        throw new AppError('Invalid verification code', 401);
      }

      user.failedLoginAttempts = 0;
      user.loginLockedUntil = null;
      if (acceptedStep !== null) {
        user.twoFactorLastStep = acceptedStep;
      }
      await user.save();

      const serializedUser = user.toJSON();
      const { session, rawRefreshToken } = await createSession({
        userId: serializedUser.id,
        userAgent: req.headers['user-agent'],
        ip: req.ip,
      });

      const token = signToken({ ...serializedUser, sid: session._id.toString() });
      setRefreshCookie(res, rawRefreshToken);

      await audit('auth.login.success', {
        actor: serializedUser.id,
        targetType: 'session',
        targetId: session._id.toString(),
        ip: req.ip,
        userAgent: req.headers['user-agent'],
        requestId: req.id,
        metadata: { mfa: true },
      });

      res.status(200).json({ token, user: serializedUser });
    })
  );

  router.post(
    '/2fa/disable',
    generalLimiter,
    requireAuth,
    requireStepUp('2fa:disable'),
    asyncHandler(async (req, res) => {
      const parsed = twoFactorDisableSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(parsed.error.issues[0]?.message || 'Invalid disable payload', 400);
      }

      const user = await User.findOne({ _id: { $eq: req.user.id } });
      if (!user || !user.twoFactorEnabled || !user.twoFactorSecretEnc) {
        throw new AppError('Two-factor authentication is not enabled', 400);
      }

      const { valid } = await passwordService.verifyPassword(parsed.data.password, user.passwordHash);
      if (!valid) {
        throw new AppError('Current password is incorrect', 401);
      }

      const secret = decryptField(user.twoFactorSecretEnc);
      const check = verifyTotpWithReplayCheck(secret, parsed.data.code, user.twoFactorLastStep);
      if (!check.valid) {
        throw new AppError('Invalid verification code', 401);
      }

      user.twoFactorEnabled = false;
      user.twoFactorSecretEnc = null;
      user.twoFactorPendingSecretEnc = null;
      user.twoFactorLastStep = check.step;
      user.recoveryCodeHashes = [];
      await user.save();

      const revokedIds = await revokeAllUserSessions(req.user.id, '2fa_disabled', {
        exceptSessionId: req.user.sid,
      });
      disconnectSessionSockets(req.app.locals.io, revokedIds, 'Two-factor authentication disabled');
      await audit('auth.2fa.disable', {
        actor: req.user.id,
        targetType: 'user',
        targetId: req.user.id,
        ip: req.ip,
        userAgent: req.headers['user-agent'],
        requestId: req.id,
      });

      res.status(200).json({ ok: true });
    })
  );

  router.post(
    '/change-password',
    generalLimiter,
    requireAuth,
    requireStepUp('password:change'),
    asyncHandler(async (req, res) => {
      const parsed = changePasswordSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(parsed.error.issues[0]?.message || 'Invalid password data', 400);
      }

      const { currentPassword, newPassword } = parsed.data;
      const user = await User.findOne({ _id: { $eq: req.user.id } });
      if (!user) {
        throw new AppError('Unauthorized', 401);
      }

      const { valid } = await passwordService.verifyPassword(currentPassword, user.passwordHash);
      if (!valid) {
        throw new AppError('Current password is incorrect', 401);
      }

      await passwordService.ensureNotBreached(newPassword);

      user.passwordHash = await passwordService.hashPassword(newPassword);
      user.failedLoginAttempts = 0;
      user.loginLockedUntil = null;
      await user.save();

      const revokedIds = await revokeAllUserSessions(req.user.id, 'password_change', {
        exceptSessionId: req.user.sid,
      });
      disconnectSessionSockets(req.app.locals.io, revokedIds, 'Password changed on another device');

      await audit('auth.password_change', {
        actor: req.user.id,
        targetType: 'user',
        targetId: req.user.id,
        ip: req.ip,
        userAgent: req.headers['user-agent'],
        requestId: req.id,
      });

      res.status(200).json({ ok: true });
    })
  );

  router.post(
    '/refresh',
    generalLimiter,
    requireCsrf,
    asyncHandler(async (req, res) => {
      const rawToken = readRefreshCookie(req);
      const result = await rotateRefreshToken(rawToken);

      if (result.status === 'reuse_detected') {
        clearRefreshCookie(res);
        disconnectSessionSockets(req.app.locals.io, result.revokedSessionIds);
        await audit('auth.token_reuse', {
          targetType: 'session',
          targetId: result.revokedSessionIds?.[0] || null,
          ip: req.ip,
          userAgent: req.headers['user-agent'],
          requestId: req.id,
          metadata: { revokedCount: result.revokedSessionIds?.length || 0 },
        });
        throw new AppError('Session expired. Please sign in again.', 401);
      }

      if (result.status === 'invalid') {
        clearRefreshCookie(res);
        throw new AppError('Invalid or expired refresh token', 401);
      }

      const user = await User.findOne({ _id: { $eq: result.session.user } });
      if (!user) {
        clearRefreshCookie(res);
        throw new AppError('Unauthorized', 401);
      }

      if (result.status === 'rotated') {
        setRefreshCookie(res, result.rawRefreshToken);
      }

      const serializedUser = user.toJSON();
      const token = signToken({ ...serializedUser, sid: result.session._id.toString() });

      res.status(200).json({
        token,
        user: serializedUser,
      });
    })
  );

  router.post(
    '/logout',
    generalLimiter,
    requireCsrf,
    asyncHandler(async (req, res) => {
      const rawToken = readRefreshCookie(req);
      const revoked = await revokeSessionByToken(rawToken, 'logout');
      clearRefreshCookie(res);

      if (revoked) {
        disconnectSessionSockets(req.app.locals.io, [revoked._id.toString()]);
        await audit('auth.logout', {
          actor: revoked.user,
          targetType: 'session',
          targetId: revoked._id.toString(),
          ip: req.ip,
          userAgent: req.headers['user-agent'],
          requestId: req.id,
        });
      }

      res.status(200).json({ ok: true });
    })
  );

  router.post(
    '/logout-all',
    generalLimiter,
    requireAuth,
    asyncHandler(async (req, res) => {
      const keepCurrent = Boolean(req.body?.keepCurrent);
      const revokedIds = await revokeAllUserSessions(req.user.id, 'logout_all', {
        exceptSessionId: keepCurrent ? req.user.sid : undefined,
      });
      if (!keepCurrent) {
        clearRefreshCookie(res);
      }
      disconnectSessionSockets(req.app.locals.io, revokedIds, 'Signed out from all devices');
      await audit('auth.logout_all', {
        actor: req.user.id,
        targetType: 'user',
        targetId: req.user.id,
        ip: req.ip,
        userAgent: req.headers['user-agent'],
        requestId: req.id,
        metadata: { keepCurrent, revokedCount: revokedIds.length },
      });
      res.status(200).json({ ok: true });
    })
  );

  router.get(
    '/sessions',
    generalLimiter,
    requireAuth,
    asyncHandler(async (req, res) => {
      const sessions = await listUserSessions(req.user.id, req.user.sid);
      res.status(200).json({ sessions });
    })
  );

  router.delete(
    '/sessions/:id',
    generalLimiter,
    requireAuth,
    asyncHandler(async (req, res) => {
      const revoked = await revokeUserSessionById(req.params.id, req.user.id, 'revoked_by_user');
      if (!revoked) {
        throw new AppError('Session not found', 404);
      }
      const sid = revoked._id.toString();
      if (sid === req.user.sid) {
        clearRefreshCookie(res);
      }
      disconnectSessionSockets(req.app.locals.io, [sid], 'You were signed out');
      await audit('auth.session.revoke', {
        actor: req.user.id,
        targetType: 'session',
        targetId: sid,
        ip: req.ip,
        userAgent: req.headers['user-agent'],
        requestId: req.id,
      });
      res.status(200).json({ ok: true, id: sid });
    })
  );

  // POST /api/v1/auth/step-up — issue short-lived (5m) purpose- & session-bound step-up token
  router.post(
    '/step-up',
    authLimiter,
    requireAuth,
    asyncHandler(async (req, res) => {
      const { purpose, password, code, recoveryCode } = req.body || {};
      if (!purpose || typeof purpose !== 'string') {
        throw new AppError('Step-up purpose is required', 400);
      }
      const user = await User.findOne({ _id: { $eq: req.user.id } });
      if (!user || !user.passwordHash) {
        throw new AppError('Password verification unavailable', 401);
      }
      const { valid } = await passwordService.verifyPassword(String(password || ''), user.passwordHash);
      if (!valid) {
        throw new AppError('Invalid credentials', 401);
      }
      if (user.twoFactorEnabled) {
        let mfaOk = false;
        if (code && user.twoFactorSecretEnc) {
          const secret = decryptField(user.twoFactorSecretEnc);
          const check = verifyTotpWithReplayCheck(secret, code, user.twoFactorLastStep);
          if (check.valid) {
            user.twoFactorLastStep = check.step;
            await user.save();
            mfaOk = true;
          }
        } else if (recoveryCode) {
          mfaOk = await consumeRecoveryCode(user._id, recoveryCode);
        }
        if (!mfaOk) {
          throw new AppError('Valid 2FA verification code required', 401);
        }
      }

      const stepUpToken = signStepUpToken({
        userId: user._id.toString(),
        sid: req.user.sid,
        purpose,
      });
      await audit('auth.step_up', {
        actor: user._id,
        targetType: 'session',
        targetId: req.user.sid,
        ip: req.ip,
        userAgent: req.headers['user-agent'],
        requestId: req.id,
        metadata: { purpose },
      });
      res.status(200).json({ stepUpToken, purpose, expiresIn: 300 });
    })
  );

  // Passkey (WebAuthn) management & passwordless login
  router.get(
    '/passkeys',
    generalLimiter,
    requireAuth,
    asyncHandler(async (req, res) => {
      const user = await User.findOne({ _id: { $eq: req.user.id } }, { passkeys: 1 }).lean();
      if (!user) throw new AppError('Unauthorized', 401);
      res.status(200).json({
        passkeys: (user.passkeys || []).map((pk) => ({
          id: pk._id.toString(),
          credentialId: pk.credentialId,
          nickname: pk.nickname,
          transports: pk.transports || [],
          backupEligible: Boolean(pk.backupEligible),
          backedUp: Boolean(pk.backedUp),
          createdAt: pk.createdAt,
          lastUsedAt: pk.lastUsedAt,
        })),
      });
    })
  );

  router.post(
    '/passkeys/register/options',
    generalLimiter,
    requireAuth,
    asyncHandler(async (req, res) => {
      const user = await User.findOne({ _id: { $eq: req.user.id } });
      if (!user) throw new AppError('Unauthorized', 401);
      const options = await createPasskeyRegistrationOptions(user);
      res.status(200).json({ options });
    })
  );

  router.post(
    '/passkeys/register/verify',
    generalLimiter,
    requireAuth,
    requireStepUp('passkey:register'),
    asyncHandler(async (req, res) => {
      const { response, nickname } = req.body || {};
      const clientDataB64 = response?.response?.clientDataJSON;
      if (!clientDataB64) {
        throw new AppError('Missing WebAuthn registration response', 400);
      }
      const clientData = JSON.parse(Buffer.from(clientDataB64, 'base64url').toString('utf8'));
      const expected = await consumeChallenge(clientData.challenge);
      if (!expected || expected.type !== 'registration' || expected.userId !== req.user.id) {
        throw new AppError('Invalid or expired WebAuthn challenge', 400);
      }

      const user = await User.findOne({ _id: { $eq: req.user.id } });
      if (!user) throw new AppError('Unauthorized', 401);

      const verification = await verifyPasskeyRegistration({
        response,
        expectedChallenge: clientData.challenge,
      });
      if (!verification.verified || !verification.registrationInfo) {
        throw new AppError('Passkey registration verification failed', 400);
      }

      const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
      user.passkeys.push({
        credentialId: credential.id,
        publicKey: Buffer.from(credential.publicKey).toString('base64url'),
        counter: credential.counter || 0,
        transports: response?.response?.transports || [],
        backupEligible: credentialDeviceType === 'multiDevice',
        backedUp: Boolean(credentialBackedUp),
        nickname: String(nickname || 'Passkey').trim().slice(0, 64) || 'Passkey',
        createdAt: new Date(),
      });
      await user.save();

      await audit('auth.passkey_registered', {
        actor: user._id,
        targetType: 'user',
        targetId: user._id.toString(),
        ip: req.ip,
        userAgent: req.headers['user-agent'],
        requestId: req.id,
        metadata: { credentialId: credential.id },
      });
      res.status(201).json({ ok: true, credentialId: credential.id });
    })
  );

  router.patch(
    '/passkeys/:id',
    generalLimiter,
    requireAuth,
    asyncHandler(async (req, res) => {
      const nickname = String(req.body?.nickname || '').trim().slice(0, 64);
      if (!nickname) throw new AppError('Nickname is required', 400);
      const user = await User.findOne({ _id: { $eq: req.user.id } });
      if (!user) throw new AppError('Unauthorized', 401);
      const pk = user.passkeys.id(String(req.params.id));
      if (!pk) throw new AppError('Passkey not found', 404);
      pk.nickname = nickname;
      await user.save();
      res.status(200).json({ ok: true, id: pk._id.toString(), nickname: pk.nickname });
    })
  );

  router.delete(
    '/passkeys/:id',
    generalLimiter,
    requireAuth,
    requireStepUp('passkey:delete'),
    asyncHandler(async (req, res) => {
      const user = await User.findOne({ _id: { $eq: req.user.id } });
      if (!user) throw new AppError('Unauthorized', 401);
      const pk = user.passkeys.id(String(req.params.id));
      if (!pk) throw new AppError('Passkey not found', 404);

      const remainingPasskeys = user.passkeys.length - 1;
      if (!user.passwordHash && remainingPasskeys < 1) {
        throw new AppError('Cannot remove your last login method', 400);
      }

      const credentialId = pk.credentialId;
      pk.deleteOne();
      await user.save();

      await audit('auth.passkey_deleted', {
        actor: user._id,
        targetType: 'user',
        targetId: user._id.toString(),
        ip: req.ip,
        userAgent: req.headers['user-agent'],
        requestId: req.id,
        metadata: { credentialId },
      });
      res.status(200).json({ ok: true });
    })
  );

  router.post(
    '/passkeys/login/options',
    authLimiter,
    asyncHandler(async (_req, res) => {
      const options = await createPasskeyAuthenticationOptions();
      res.status(200).json({ options });
    })
  );

  router.post(
    '/passkeys/login/verify',
    authLimiter,
    asyncHandler(async (req, res) => {
      const { response } = req.body || {};
      const clientDataB64 = response?.response?.clientDataJSON;
      if (!clientDataB64 || !response?.id) {
        throw new AppError('Missing WebAuthn assertion response', 400);
      }
      const clientData = JSON.parse(Buffer.from(clientDataB64, 'base64url').toString('utf8'));
      const expected = await consumeChallenge(clientData.challenge);
      if (!expected || expected.type !== 'authentication') {
        throw new AppError('Invalid or expired WebAuthn challenge', 401);
      }

      const user = await User.findOne({ 'passkeys.credentialId': { $eq: String(response.id) } });
      if (!user || user.isSystem || user.suspendedAt) {
        throw new AppError('Unauthorized', 401);
      }
      const pk = user.passkeys.find((p) => p.credentialId === response.id);
      if (!pk) throw new AppError('Unauthorized', 401);

      const verification = await verifyPasskeyAuthentication({
        passkey: pk,
        response,
        expectedChallenge: clientData.challenge,
      });
      if (!verification.verified || !verification.authenticationInfo) {
        throw new AppError('Passkey verification failed', 401);
      }

      const newCounter = verification.authenticationInfo.newCounter;
      if (detectPasskeyClone(pk.counter, newCounter)) {
        await audit('auth.passkey_clone_suspected', {
          actor: user._id,
          targetType: 'user',
          targetId: user._id.toString(),
          ip: req.ip,
          userAgent: req.headers['user-agent'],
          requestId: req.id,
          metadata: { credentialId: pk.credentialId, previousCounter: pk.counter, newCounter },
        });
        throw new AppError('Passkey clone suspected; credential rejected', 401);
      }

      pk.counter = newCounter;
      pk.lastUsedAt = new Date();
      await user.save();

      const { session, rawRefreshToken } = await createSession({
        userId: user._id,
        userAgent: req.headers['user-agent'],
        ip: req.ip,
        authMethods: ['passkey'],
        authTime: new Date(),
      });
      setRefreshCookie(res, rawRefreshToken);
      const serializedUser = user.toJSON();
      const token = signToken({ ...serializedUser, sid: session._id.toString() });

      await audit('auth.passkey_login', {
        actor: user._id,
        targetType: 'session',
        targetId: session._id.toString(),
        ip: req.ip,
        userAgent: req.headers['user-agent'],
        requestId: req.id,
        metadata: { credentialId: pk.credentialId },
      });

      res.status(200).json({
        token,
        user: serializedUser,
        session: {
          id: session._id.toString(),
          expiresAt: session.expiresAt,
        },
      });
    })
  );

  // Account recovery: uniform response & timing, 15m single-use token, revokes all sessions, preserves 2FA
  router.post(
    '/forgot',
    authLimiter,
    asyncHandler(async (req, res) => {
      const email = String(req.body?.email || '').trim().toLowerCase();
      const user = email ? await User.findOne({ email: { $eq: email }, isSystem: { $ne: true } }) : null;
      if (!user) {
        // Equalize timing with dummy work
        await passwordService.verifyDummyPassword('dummy-forgot-timing-check');
      } else {
        const rawToken = crypto.randomBytes(32).toString('hex');
        user.passwordResetTokenHash = hashResetToken(rawToken);
        user.passwordResetExpiresAt = new Date(Date.now() + 15 * 60_000);
        await user.save();
        // Asynchronous dispatch hook (queue/mailer); never log rawToken or return it
        setImmediate(() => {
          audit('auth.password_reset_requested', {
            actor: user._id,
            targetType: 'user',
            targetId: user._id.toString(),
            ip: req.ip,
            requestId: req.id,
          }).catch(() => {});
        });
      }
      res.status(200).json({
        ok: true,
        message: 'If an account with that email exists, a password reset link has been sent.',
      });
    })
  );

  router.post(
    '/reset-password',
    authLimiter,
    asyncHandler(async (req, res) => {
      const { token, newPassword } = req.body || {};
      if (!token || typeof token !== 'string' || !newPassword || typeof newPassword !== 'string') {
        throw new AppError('Valid reset token and newPassword are required', 400);
      }

      const tokenHash = hashResetToken(token);
      const user = await User.findOneAndUpdate(
        {
          passwordResetTokenHash: { $eq: String(tokenHash) },
          passwordResetExpiresAt: { $gt: new Date() },
        },
        {
          $set: {
            passwordResetTokenHash: null,
            passwordResetExpiresAt: null,
          },
        },
        { new: true }
      );
      if (!user) {
        throw new AppError('Invalid or expired password reset token', 400);
      }

      await passwordService.ensureNotBreached(newPassword);
      user.passwordHash = await passwordService.hashPassword(newPassword);
      // Note: twoFactorEnabled is NEVER disabled during password reset.
      await user.save();

      const revokedIds = await revokeAllUserSessions(user._id, 'password_reset');
      disconnectSessionSockets(req.app.locals.io, revokedIds, 'Password was reset');

      await audit('auth.password_reset', {
        actor: user._id,
        targetType: 'user',
        targetId: user._id.toString(),
        ip: req.ip,
        userAgent: req.headers['user-agent'],
        requestId: req.id,
        metadata: { revokedSessions: revokedIds.length, twoFactorPreserved: Boolean(user.twoFactorEnabled) },
      });

      res.status(200).json({ ok: true });
    })
  );

  return router;
}
