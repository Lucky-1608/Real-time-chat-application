import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import app from '../src/app.js';
import {
  getCookieNames,
  readCsrfCookie,
  readRefreshCookie,
} from '../src/services/cookiePolicy.js';
import { getBrowserSecurityHeaders } from '../src/services/browserHardening.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe('Sub-phase 18.4: Cookie Prefixes, CSP/Trusted Types, COOP/CORP & Cache Hardening', () => {
  // THREAT: T-WEB-COOKIE-01
  it('supports dual-accept cookie prefix migration and rejects unprefixed cookies when enforced', () => {
    expect(getCookieNames('legacy')).toEqual({
      refresh: 'refreshToken',
      csrf: 'csrfToken',
    });
    expect(getCookieNames('enforced')).toEqual({
      refresh: '__Secure-refreshToken',
      csrf: '__Secure-csrfToken',
    });

    const reqLegacyOnly = {
      cookies: { refreshToken: 'legacy-rt', csrfToken: 'legacy-csrf' },
    };
    // Dual accepts both legacy and prefixed cookies
    expect(readRefreshCookie(reqLegacyOnly, 'dual')).toBe('legacy-rt');
    expect(readCsrfCookie(reqLegacyOnly, 'dual')).toBe('legacy-csrf');

    // Enforced rejects unprefixed cookies
    expect(readRefreshCookie(reqLegacyOnly, 'enforced')).toBeNull();
    expect(readCsrfCookie(reqLegacyOnly, 'enforced')).toBeNull();

    const reqPrefixed = {
      cookies: { '__Secure-refreshToken': 'sec-rt', '__Secure-csrfToken': 'sec-csrf' },
    };
    expect(readRefreshCookie(reqPrefixed, 'enforced')).toBe('sec-rt');
    expect(readCsrfCookie(reqPrefixed, 'enforced')).toBe('sec-csrf');
  });

  // THREAT: T-WEB-CSP-02
  it('sets form-action, Trusted Types report-only/enforce headers, and client nginx hardening', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.headers['content-security-policy']).toContain("form-action 'self'");
    expect(res.headers['content-security-policy']).toContain("object-src 'none'");
    expect(res.headers['content-security-policy-report-only']).toContain(
      "require-trusted-types-for 'script'"
    );

    const enforced = getBrowserSecurityHeaders({
      trustedTypesMode: 'enforce',
      isolationMode: 'enforce',
    });
    expect(enforced.reportOnlyCsp).toBeNull();
    expect(enforced.coepHeader).toBe('Cross-Origin-Embedder-Policy');

    const nginxConf = fs.readFileSync(
      path.resolve(__dirname, '../../client/nginx.conf'),
      'utf8'
    );
    expect(nginxConf).toContain("form-action 'self'");
    expect(nginxConf).toContain("require-trusted-types-for 'script'");
    expect(nginxConf).toContain('Cross-Origin-Opener-Policy');
    expect(nginxConf).toContain('Cross-Origin-Resource-Policy');
  });

  // THREAT: T-WEB-ISOLATION-01
  it('sets COOP, CORP, and two-step COEP headers on responses', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.headers['cross-origin-opener-policy']).toBe('same-origin');
    expect(res.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(res.headers['cross-origin-embedder-policy-report-only']).toBe('credentialless');
  });

  // THREAT: T-WEB-CACHE-01
  it('disables HTTP caching on sensitive auth, account, and admin routes', async () => {
    const csrfRes = await request(app).get('/api/v1/auth/csrf');
    expect(csrfRes.status).toBe(200);
    expect(csrfRes.headers['cache-control']).toContain('no-store');
    expect(csrfRes.headers['pragma']).toBe('no-cache');

    const adminRes = await request(app).get('/api/v1/admin/audit');
    expect(adminRes.status).toBe(401);
    expect(adminRes.headers['cache-control']).toContain('no-store');
  });
});
