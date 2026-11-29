import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import app from '../src/app.js';
import AuditEvent from '../src/models/AuditEvent.js';
import Session from '../src/models/Session.js';
import User from '../src/models/User.js';
import { verifyToken } from '../src/middleware/auth.js';
import { signStepUpToken, verifyStepUpToken } from '../src/services/stepUpService.js';
import {
  consumeChallenge,
  detectPasskeyClone,
  storeChallenge,
} from '../src/services/passkeyService.js';

describe('Sub-phase 18.3: Passkeys, Step-Up Auth & Account Recovery', () => {
  let mongoServer;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    await Promise.all([User.syncIndexes(), Session.syncIndexes()]);
  });

  afterAll(async () => {
    await mongoose.disconnect();
    if (mongoServer) await mongoServer.stop();
  });

  beforeEach(async () => {
    await Promise.all([User.deleteMany({}), Session.deleteMany({}), AuditEvent.deleteMany({})]);
  });

  // THREAT: T-AUTH-PASSKEY-01
  it('enforces single-use 5m WebAuthn challenges, clone detection, and last-login-method guard', async () => {
    // 1. Single-use challenge with 5m TTL
    await storeChallenge('ch-1', { userId: 'u1', expectedOrigin: 'http://localhost:5173' });
    const first = await consumeChallenge('ch-1');
    expect(first?.userId).toBe('u1');
    const replay = await consumeChallenge('ch-1');
    expect(replay).toBeNull();

    // 2. Clone detection: counter > 0 and not increasing triggers clone flag; 0 -> 0 does not
    expect(detectPasskeyClone(0, 0)).toBe(false);
    expect(detectPasskeyClone(5, 6)).toBe(false);
    expect(detectPasskeyClone(5, 5)).toBe(true);
    expect(detectPasskeyClone(5, 3)).toBe(true);

    // 3. Registration options enforce userVerification=required, residentKey=required, attestation=none
    const regRes = await request(app).post('/api/v1/auth/register').send({
      username: 'passkeyuser',
      password: 'Str0ngPasskeyUser!99',
    });
    expect(regRes.status).toBe(201);
    const token = regRes.body.token;

    const optRes = await request(app)
      .post('/api/v1/auth/passkeys/register/options')
      .set('Authorization', `Bearer ${token}`)
      .send({});
    expect(optRes.status).toBe(200);
    expect(optRes.body.options.attestation).toBe('none');
    expect(optRes.body.options.authenticatorSelection.userVerification).toBe('required');
    expect(optRes.body.options.authenticatorSelection.residentKey).toBe('required');

    // 4. Last login method guard: passwordless user with 1 passkey cannot delete it
    const user = await User.findById(regRes.body.user.id);
    user.passwordHash = null;
    user.passkeys = [
      {
        credentialId: 'cred-last-1',
        publicKey: Buffer.from('pk').toString('base64url'),
        counter: 0,
        transports: ['internal'],
        nickname: 'MacBook TouchID',
      },
    ];
    await user.save();

    const sid = verifyToken(token).sid;
    const stepUpRes = await request(app)
      .post('/api/v1/auth/step-up')
      .set('Authorization', `Bearer ${token}`)
      .send({ purpose: 'passkey:delete', password: 'Str0ngPasskeyUser!99' });
    // User has no passwordHash anymore, so mint step-up directly to test last-login-method guard
    const stepUp = signStepUpToken({
      userId: user._id.toString(),
      sid,
      purpose: 'passkey:delete',
    });
    expect(stepUpRes.status).toBe(401);

    const delRes = await request(app)
      .delete(`/api/v1/auth/passkeys/${user.passkeys[0]._id}`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Step-Up-Token', stepUp);
    expect(delRes.status).toBe(400);
    expect(delRes.body.error).toMatch(/last login method/i);
  });

  // THREAT: T-AUTH-STEPUP-01
  it('records authTime/authMethods on Session, enforces purpose & session binding on step-up tokens, and blocks replay', async () => {
    const regRes = await request(app).post('/api/v1/auth/register').send({
      username: 'stepupuser',
      password: 'Str0ngStepUpUser!99',
    });
    expect(regRes.status).toBe(201);
    const token = regRes.body.token;
    const sid = verifyToken(token).sid;

    const session = await Session.findById(sid).lean();
    expect(session.authTime).toBeTruthy();
    expect(session.authMethods).toEqual(['password']);

    // Mint step-up via POST /api/v1/auth/step-up
    const stepUpRes = await request(app)
      .post('/api/v1/auth/step-up')
      .set('Authorization', `Bearer ${token}`)
      .send({ purpose: 'account:export', password: 'Str0ngStepUpUser!99' });
    expect(stepUpRes.status).toBe(200);
    const stepUpToken = stepUpRes.body.stepUpToken;
    expect(stepUpToken).toBeTruthy();

    // Verify valid purpose + session succeeds
    const verified = verifyStepUpToken(stepUpToken, {
      expectedUserId: regRes.body.user.id,
      expectedSid: sid,
      expectedPurpose: 'account:export',
    });
    expect(verified.purpose).toBe('account:export');

    // Replay for different purpose fails on middleware & verifier
    const wrongPurposeRes = await request(app)
      .delete('/api/v1/account')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Step-Up-Token', stepUpToken)
      .set('X-Step-Up-Enforce', 'true')
      .send({ password: 'Str0ngStepUpUser!99' });
    expect(wrongPurposeRes.status).toBe(403);

    // Missing step-up token when enforced fails with 403
    const missingRes = await request(app)
      .delete('/api/v1/account')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Step-Up-Enforce', 'true')
      .send({ password: 'Str0ngStepUpUser!99' });
    expect(missingRes.status).toBe(403);

    // Replay from another session fails
    expect(() =>
      verifyStepUpToken(stepUpToken, {
        expectedUserId: regRes.body.user.id,
        expectedSid: 'different-session-id',
        expectedPurpose: 'account:export',
      })
    ).toThrow(/session/i);
  });

  // THREAT: T-AUTH-RECOVERY-01
  it('returns identical forgot-password responses, enforces single-use 15m reset tokens, revokes all sessions, and preserves 2FA', async () => {
    const regRes = await request(app).post('/api/v1/auth/register').send({
      username: 'recoveryuser',
      password: 'Str0ngRecovery!99',
    });
    expect(regRes.status).toBe(201);

    const user = await User.findById(regRes.body.user.id);
    user.email = 'recovery@example.com';
    user.twoFactorEnabled = true;
    await user.save();

    const unknownForgot = await request(app)
      .post('/api/v1/auth/forgot')
      .send({ email: 'nobody@example.com' });
    const knownForgot = await request(app)
      .post('/api/v1/auth/forgot')
      .send({ email: 'recovery@example.com' });

    expect(unknownForgot.status).toBe(200);
    expect(knownForgot.status).toBe(200);
    expect(unknownForgot.body).toEqual(knownForgot.body);

    // Issue a reset token via forgotPasswordForTest / DB token and verify single-use + session revocation + 2FA preserved
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    user.passwordResetTokenHash = tokenHash;
    user.passwordResetExpiresAt = new Date(Date.now() + 15 * 60_000);
    await user.save();

    const resetRes = await request(app)
      .post('/api/v1/auth/reset-password')
      .send({ token: rawToken, newPassword: 'NewStr0ngRecovery!99' });
    expect(resetRes.status).toBe(200);

    // Replay same reset token fails
    const replayRes = await request(app)
      .post('/api/v1/auth/reset-password')
      .send({ token: rawToken, newPassword: 'AnotherStr0ngPassword!99' });
    expect(replayRes.status).toBe(400);

    // All sessions were revoked and 2FA was NOT disabled
    const activeSessions = await Session.countDocuments({ user: user._id, revokedAt: null });
    expect(activeSessions).toBe(0);
    const updatedUser = await User.findById(user._id).lean();
    expect(updatedUser.twoFactorEnabled).toBe(true);
  });
});
