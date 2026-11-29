import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import app from '../src/app.js';
import env from '../src/config/env.js';
import { signToken, verifyToken } from '../src/middleware/auth.js';
import { decryptField, encryptField, rotateEncryptedField } from '../src/services/cryptoService.js';
import {
  assertProductionSecretsSafe,
  VaultSecretsProvider,
} from '../src/services/secretsProvider.js';
import { createKeyring, defaultKeyring } from '../src/services/keyring.js';
import {
  bumpGlobalTokenEpoch,
  getGlobalTokenEpoch,
  resetGlobalTokenEpochForTests,
} from '../src/services/tokenEpoch.js';

function b64u(input) {
  return Buffer.from(input).toString('base64url');
}

describe('Sub-phase 18.1: Secrets Management, Key Rotation & JWT Hardening', () => {
  beforeAll(() => {
    resetGlobalTokenEpochForTests();
  });

  // THREAT: T-SECRET-01
  it('refuses file-based secrets in production and supports Vault refresh without restart', async () => {
    expect(() =>
      assertProductionSecretsSafe({
        nodeEnv: 'production',
        providerType: 'env-file',
        envFileDetected: false,
      })
    ).toThrow(/production/i);

    expect(() =>
      assertProductionSecretsSafe({
        nodeEnv: 'production',
        providerType: 'vault',
        envFileDetected: true,
      })
    ).toThrow(/\.env/i);

    expect(() =>
      assertProductionSecretsSafe({
        nodeEnv: 'production',
        providerType: 'vault',
        envFileDetected: false,
      })
    ).not.toThrow();

    let version = 1;
    const provider = new VaultSecretsProvider({
      vaultAddr: 'https://vault.internal:8200',
      vaultToken: 'hvs.test-token',
      secretPath: 'secret/data/pulsechat/prod',
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          data: {
            data: {
              JWT_ISSUER: `pulsechat-v${version}`,
            },
          },
        }),
      }),
    });

    await provider.refreshSecrets();
    expect(provider.getSecret('JWT_ISSUER')).toBe('pulsechat-v1');
    version = 2;
    expect(provider.getSecret('JWT_ISSUER')).toBe('pulsechat-v1'); // cached
    await provider.refreshSecrets();
    expect(provider.getSecret('JWT_ISSUER')).toBe('pulsechat-v2'); // refreshed without restart
  });

  // THREAT: T-KEYRING-01
  it('supports keyring rotation, verify-only verification, retire guard, and ciphertext decryption after rotation', async () => {
    const ring = createKeyring();
    const firstJwt = ring.getActiveKey('jwt');
    expect(firstJwt.state).toBe('active');

    const secondJwt = ring.rotateKey('jwt');
    expect(secondJwt.kid).not.toBe(firstJwt.kid);
    expect(ring.getKey('jwt', firstJwt.kid).state).toBe('verify-only');
    expect(ring.getActiveKey('jwt').kid).toBe(secondJwt.kid);
    expect(ring.getVerifiableKeys('jwt').map((k) => k.kid)).toEqual([
      secondJwt.kid,
      firstJwt.kid,
    ]);

    // Retire refuses active key and refuses verify-only key still in use
    await expect(ring.retireKey('jwt', secondJwt.kid)).rejects.toThrow(/active/i);
    await expect(
      ring.retireKey('jwt', firstJwt.kid, { isKeyInUse: async () => true })
    ).rejects.toThrow(/in use/i);

    await ring.retireKey('jwt', firstJwt.kid, { isKeyInUse: async () => false });
    expect(ring.getKey('jwt', firstJwt.kid).state).toBe('retired');
    expect(ring.getVerifiableKeys('jwt').map((k) => k.kid)).toEqual([secondJwt.kid]);

    // Encryption rotation: ciphertext encrypted with k1 decrypts after rotating to k2
    const k1 = ring.getActiveKey('encryption');
    const sealed = encryptField('sensitive-totp-secret', {
      keyId: k1.kid,
      key: k1.secret,
    });
    const k2 = ring.rotateKey('encryption');
    const keysById = new Map(ring.getVerifiableKeys('encryption').map((k) => [k.kid, k.secret]));
    expect(decryptField(sealed, { keysById })).toBe('sensitive-totp-secret');

    const reencrypted = rotateEncryptedField(sealed, {
      keysById,
      newKeyId: k2.kid,
      newKey: k2.secret,
    });
    expect(reencrypted.startsWith(`${k2.kid}:`)).toBe(true);
    expect(decryptField(reencrypted, { keysById })).toBe('sensitive-totp-secret');
  });

  // THREAT: T-JWT-01
  it('blocks HS256 algorithm confusion with public key and blocks alg=none tokens', () => {
    const activeJwt = defaultKeyring.getActiveKey('jwt');

    // Attempt algorithm confusion: sign HS256 using Ed25519 public key PEM as HMAC secret
    const confusedToken = jwt.sign(
      {
        sub: 'user-1',
        username: 'attacker',
        sid: 'sid-1',
        iss: env.JWT_ISSUER,
        aud: env.JWT_AUDIENCE,
        jti: crypto.randomUUID(),
      },
      activeJwt.publicKeyPem,
      { algorithm: 'HS256', header: { alg: 'HS256', kid: activeJwt.kid } }
    );
    expect(() => verifyToken(confusedToken, { allowLegacyHs256: false })).toThrow(/Unauthorized/i);

    // Attempt alg=none attack
    const noneHeader = b64u(JSON.stringify({ alg: 'none', typ: 'JWT', kid: activeJwt.kid }));
    const nonePayload = b64u(
      JSON.stringify({
        sub: 'user-1',
        username: 'attacker',
        sid: 'sid-1',
        iss: env.JWT_ISSUER,
        aud: env.JWT_AUDIENCE,
        exp: Math.floor(Date.now() / 1000) + 300,
        jti: crypto.randomUUID(),
      })
    );
    expect(() => verifyToken(`${noneHeader}.${nonePayload}.`)).toThrow(/Unauthorized/i);
  });

  // THREAT: T-JWT-02
  it('enforces iss, aud, exp, kid pinning, verify-only rotation, and /.well-known/jwks.json', async () => {
    const token = signToken({ id: 'u1', username: 'alice', sid: 's1' });
    const [rawHeader, rawPayload] = token.split('.');
    const header = JSON.parse(Buffer.from(rawHeader, 'base64url').toString('utf8'));
    const payload = JSON.parse(Buffer.from(rawPayload, 'base64url').toString('utf8'));

    expect(header.alg).toBe('EdDSA');
    expect(header.kid).toBeTruthy();
    expect(payload.iss).toBe(env.JWT_ISSUER);
    expect(payload.aud).toBe(env.JWT_AUDIENCE);
    expect(payload.jti).toBeTruthy();

    // Wrong iss / aud / expired / unknown kid
    const activeKey = defaultKeyring.getActiveKey('jwt');
    const signCustom = (customPayload, customKid = activeKey.kid) => {
      const h = b64u(JSON.stringify({ alg: 'EdDSA', typ: 'JWT', kid: customKid }));
      const p = b64u(JSON.stringify(customPayload));
      const sig = crypto.sign(null, Buffer.from(`${h}.${p}`), activeKey.privateKey).toString('base64url');
      return `${h}.${p}.${sig}`;
    };

    const now = Math.floor(Date.now() / 1000);
    expect(() =>
      verifyToken(
        signCustom({ sub: 'u1', username: 'alice', sid: 's1', iss: 'evil', aud: env.JWT_AUDIENCE, iat: now, exp: now + 60, jti: '1' })
      )
    ).toThrow(/Unauthorized/i);

    expect(() =>
      verifyToken(
        signCustom({ sub: 'u1', username: 'alice', sid: 's1', iss: env.JWT_ISSUER, aud: 'wrong-aud', iat: now, exp: now + 60, jti: '2' })
      )
    ).toThrow(/Unauthorized/i);

    expect(() =>
      verifyToken(
        signCustom({ sub: 'u1', username: 'alice', sid: 's1', iss: env.JWT_ISSUER, aud: env.JWT_AUDIENCE, iat: now - 120, exp: now - 30, jti: '3' })
      )
    ).toThrow(/Unauthorized/i);

    expect(() =>
      verifyToken(
        signCustom(
          { sub: 'u1', username: 'alice', sid: 's1', iss: env.JWT_ISSUER, aud: env.JWT_AUDIENCE, iat: now, exp: now + 60, jti: '4' },
          'unknown-kid-999'
        )
      )
    ).toThrow(/Unauthorized/i);

    // Rotate JWT key: old token remains verifiable (verify-only), new token gets new kid
    const oldKid = activeKey.kid;
    const rotated = defaultKeyring.rotateKey('jwt');
    expect(verifyToken(token).id).toBe('u1');
    const newToken = signToken({ id: 'u2', username: 'bob', sid: 's2' });
    const newHeader = JSON.parse(Buffer.from(newToken.split('.')[0], 'base64url').toString('utf8'));
    expect(newHeader.kid).toBe(rotated.kid);

    // JWKS endpoint exposes active + verify-only public keys, never private 'd' or retired keys
    const jwksRes = await request(app).get('/.well-known/jwks.json');
    expect(jwksRes.status).toBe(200);
    expect(jwksRes.headers['cache-control']).toContain('max-age=');
    const kids = jwksRes.body.keys.map((k) => k.kid);
    expect(kids).toContain(oldKid);
    expect(kids).toContain(rotated.kid);
    for (const k of jwksRes.body.keys) {
      expect(k.kty).toBe('OKP');
      expect(k.crv).toBe('Ed25519');
      expect(k.alg).toBe('EdDSA');
      expect(k.d).toBeUndefined();
    }
  });

  // THREAT: T-JWT-03
  it('dual-accepts legacy HS256 tokens during migration and rejects them after cutover flag', () => {
    const legacyToken = jwt.sign(
      { sub: 'u1', username: 'legacy', sid: 's1' },
      env.JWT_SECRET,
      { algorithm: 'HS256', expiresIn: '15m' }
    );

    const accepted = verifyToken(legacyToken, { allowLegacyHs256: true });
    expect(accepted.id).toBe('u1');

    expect(() => verifyToken(legacyToken, { allowLegacyHs256: false })).toThrow(/Unauthorized/i);
  });

  // THREAT: T-JWT-04
  it('invalidates previously issued EdDSA tokens immediately when global token epoch is bumped', () => {
    const beforeEpoch = getGlobalTokenEpoch();
    const token = signToken({ id: 'u1', username: 'alice', sid: 's1' });
    expect(verifyToken(token).epoch).toBe(beforeEpoch);

    bumpGlobalTokenEpoch();
    expect(() => verifyToken(token)).toThrow(/Unauthorized/i);

    const freshToken = signToken({ id: 'u1', username: 'alice', sid: 's1' });
    expect(verifyToken(freshToken).id).toBe('u1');
  });
});
