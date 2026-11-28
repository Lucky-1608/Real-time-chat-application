import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import app from '../src/app.js';
import { decryptField, encryptField } from '../src/services/cryptoService.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe('Phase 18.0: Baseline Security Scan Fixes', () => {
  // THREAT: T-CRYPTO-01
  it('enforces explicit 16-byte AES-256-GCM authTagLength and rejects truncated tags', () => {
    const sealed = encryptField('top-secret-totp');
    expect(sealed).toBeTruthy();
    expect(decryptField(sealed)).toBe('top-secret-totp');

    const [keyId, ivHex, tagHex, cipherHex] = sealed.split(':');
    expect(Buffer.from(tagHex, 'hex')).toHaveLength(16);

    const truncatedTagHex = tagHex.slice(0, 8); // 4 bytes instead of 16
    expect(() => decryptField(`${keyId}:${ivHex}:${truncatedTagHex}:${cipherHex}`)).toThrow(
      /Invalid AES-GCM auth tag length/
    );
  });

  // THREAT: T-WEB-01
  it('sets required security headers on API routes and client nginx config', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['content-security-policy']).toBeTruthy();
    expect(res.headers['referrer-policy']).toBeTruthy();

    const nginxConf = fs.readFileSync(
      path.resolve(__dirname, '../../client/nginx.conf'),
      'utf8'
    );
    expect(nginxConf).toContain('server_tokens off;');
    expect(nginxConf).toContain('X-Content-Type-Options "nosniff"');
    expect(nginxConf).toContain('X-Frame-Options "DENY"');
    expect(nginxConf).toContain('Strict-Transport-Security');
    expect(nginxConf).toContain('Content-Security-Policy');
    expect(nginxConf).toContain('Referrer-Policy');
  });
});
