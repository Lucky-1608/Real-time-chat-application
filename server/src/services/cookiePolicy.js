import env from '../config/env.js';

export function getCookieNames(mode = env.COOKIE_PREFIX_MODE) {
  if (mode === 'enforced' || mode === 'dual') {
    return {
      refresh: '__Secure-refreshToken',
      csrf: '__Secure-csrfToken',
    };
  }
  return {
    refresh: 'refreshToken',
    csrf: 'csrfToken',
  };
}

export function readRefreshCookie(req, mode = env.COOKIE_PREFIX_MODE) {
  const cookies = req?.cookies || {};
  if (mode === 'enforced') {
    return cookies['__Secure-refreshToken'] || null;
  }
  if (mode === 'dual') {
    return cookies['__Secure-refreshToken'] || cookies.refreshToken || null;
  }
  return cookies.refreshToken || cookies['__Secure-refreshToken'] || null;
}

export function readCsrfCookie(req, mode = env.COOKIE_PREFIX_MODE) {
  const cookies = req?.cookies || {};
  if (mode === 'enforced') {
    return cookies['__Secure-csrfToken'] || null;
  }
  if (mode === 'dual') {
    return cookies['__Secure-csrfToken'] || cookies.csrfToken || null;
  }
  return cookies.csrfToken || cookies['__Secure-csrfToken'] || null;
}
