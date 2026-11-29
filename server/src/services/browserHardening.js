import env from '../config/env.js';

export function getBrowserSecurityHeaders({
  trustedTypesMode = env.TRUSTED_TYPES_MODE,
  isolationMode = env.CROSS_ORIGIN_ISOLATION_MODE,
} = {}) {
  const reportOnlyCsp =
    trustedTypesMode === 'report-only'
      ? "require-trusted-types-for 'script'; trusted-types default dompurify; report-uri /api/csp-report"
      : null;

  const coepHeader =
    isolationMode === 'enforce'
      ? 'Cross-Origin-Embedder-Policy'
      : isolationMode === 'report-only'
        ? 'Cross-Origin-Embedder-Policy-Report-Only'
        : null;

  return {
    coop: 'same-origin',
    corp: 'same-origin',
    coepHeader,
    coepValue: coepHeader ? 'credentialless' : null,
    reportOnlyCsp,
  };
}

export function browserIsolationMiddleware() {
  return (_req, res, next) => {
    const cfg = getBrowserSecurityHeaders();
    res.setHeader('Cross-Origin-Opener-Policy', cfg.coop);
    res.setHeader('Cross-Origin-Resource-Policy', cfg.corp);
    if (cfg.coepHeader && cfg.coepValue) {
      res.setHeader(cfg.coepHeader, cfg.coepValue);
    }
    if (cfg.reportOnlyCsp) {
      res.setHeader('Content-Security-Policy-Report-Only', cfg.reportOnlyCsp);
    }
    next();
  };
}

export function noStoreMiddleware(_req, res, next) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  next();
}
