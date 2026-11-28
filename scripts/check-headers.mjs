const API_BASE = process.env.API_URL || 'http://127.0.0.1:4000';
const CLIENT_BASE = process.env.CLIENT_URL || 'http://127.0.0.1:5173';

const ROUTE_CHECKS = [
  { name: 'Health', url: `${API_BASE}/health` },
  { name: 'Auth CSRF', url: `${API_BASE}/api/v1/auth/csrf` },
  { name: 'Config', url: `${API_BASE}/api/config` },
  { name: 'Workspaces (unauth 401)', url: `${API_BASE}/api/v1/workspaces` },
  { name: 'Rooms (unauth 401)', url: `${API_BASE}/api/v1/rooms` },
  { name: 'Admin (unauth 401)', url: `${API_BASE}/api/v1/admin/audit` },
  { name: 'Legacy /api/rooms (Deprecated)', url: `${API_BASE}/api/rooms`, expectDeprecation: true },
  { name: 'Client Root', url: `${CLIENT_BASE}/`, isClient: true },
];

const REQUIRED_API_HEADERS = [
  'x-content-type-options',
  'x-frame-options',
  'strict-transport-security',
  'content-security-policy',
  'referrer-policy',
];

async function run() {
  const results = [];
  let failures = 0;

  for (const check of ROUTE_CHECKS) {
    try {
      const res = await fetch(check.url, { redirect: 'manual' });
      const missing = [];
      for (const h of REQUIRED_API_HEADERS) {
        if (!res.headers.get(h)) {
          missing.push(h);
        }
      }
      if (check.expectDeprecation && res.headers.get('deprecation') !== 'true') {
        missing.push('deprecation: true');
      }
      if (missing.length > 0) failures += 1;
      results.push({
        name: check.name,
        status: res.status,
        missing,
        csp: res.headers.get('content-security-policy') || '',
      });
    } catch (err) {
      failures += 1;
      results.push({ name: check.name, status: 'ERR', missing: [err.message], csp: '' });
    }
  }

  console.table(
    results.map((r) => ({
      Route: r.name,
      Status: r.status,
      Missing: r.missing.length ? r.missing.join(', ') : 'NONE',
    }))
  );

  if (process.argv.includes('--strict') && failures > 0) {
    process.exit(1);
  }
}

run();
