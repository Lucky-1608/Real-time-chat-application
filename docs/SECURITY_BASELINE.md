# PulseChat Security Baseline (Sub-phase 18.0)

**Date:** 2026-11-28
**Baseline Commit:** `d5d0da2` (pre-18.0) -> Remediated in Sub-phase 18.0

## 1. Scanners Executed

| Scanner | Scope / Config | Baseline Result | Post-Fix Result |
| :--- | :--- | :--- | :--- |
| `npm audit` (client) | `client/package-lock.json` | 0 vulnerabilities | 0 vulnerabilities |
| `npm audit` (server) | `server/package-lock.json` | 9 vulnerabilities (2 critical, 2 high, 5 moderate) | **0 vulnerabilities** |
| `gitleaks` | Full git history (56 commits, 1.61 MB) | 5 dummy test/CI findings | **0 leaks** (with `.gitleaks.toml`) |
| `Semgrep` | `p/owasp-top-ten`, `p/nodejs`, `p/react`, `p/typescript`, `p/jwt` on `server/src` & `client/src` | 1 ERROR finding (`gcm-no-tag-length`) | **0 findings** |
| `CodeQL` | `javascript-typescript`, `security-extended` | Not installed locally | Wired in `.github/workflows/codeql.yml` |
| `Trivy` (server) | `real-timechatapplication-server` (`HIGH,CRITICAL`) | `node-tar` + Alpine OS CVEs | **0 HIGH/CRITICAL** |
| `Trivy` (client) | `real-timechatapplication-client` (`HIGH,CRITICAL`) | Alpine OS + `libxml2` CVEs | **0 HIGH/CRITICAL** (`alpine 3.24.4`) |
| `OWASP ZAP` (API) | `zap-baseline.py` on `/health` + `zap-api-scan.py` on `server/openapi.json` | 0 FAIL, 1 WARN (`/health` cacheable), 119 PASS | 0 FAIL |
| `OWASP ZAP` (Client) | `zap-baseline.py` on `http://host.docker.internal:5173/` | — | 0 FAIL, 4 WARN (COEP/CSP fallback), 64 PASS |
| `check-headers.mjs` | 7 API route groups + Client Root (`:5173`) | API: 7/7 PASS; Client: 5 headers missing | **8/8 PASS (`NONE` missing)** |

Re-run all local scanners in one command:
```bash
npm run security:scan
```

---

## 2. Findings & Triage Table

| ID | Tool | Severity | Finding / Location | Status | Fix Commit / Justification |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `SEC-001` | `npm audit` (server) | Critical / Moderate | `tinypool` (`GHSA-5gmw-xhrv-c9v3`, `GHSA-85c8-ppgw-ccpr`), `vitest` (`GHSA-82fw-gwwq-j7x9`, `GHSA-qxg6-89mg-rqv8`), `@vitest/coverage-v8`, `glob`, `minimatch` (devDependencies) | **Fixed** | Upgraded to `vitest@5.1.2` and `@vitest/coverage-v8@5.1.2` in Sub-phase 18.0 (`server/package.json`); `npm audit` reports 0 vulnerabilities. |
| `SEC-002` | `npm audit` (server) | High | `zod < 4.6.6` (`GHSA-mrhx-c7xc-m3w5`) & `@asteasolutions/zod-to-openapi` (unbounded collection memory exhaustion) | **Fixed** | Upgraded to `zod@4.6.7` and `@asteasolutions/zod-to-openapi@9.1.0` in Sub-phase 18.0; `npm run openapi:check` and all 39 test files pass. |
| `SEC-003` | `gitleaks` | Info (5 hits) | `generic-api-key` matches on test/CI/local-dev dummy strings in `server/tests/setup.js:4,10`, `server/tests/outgoingWebhooksAndSsrf.test.js:167`, `.github/workflows/ci.yml:89-90`, `docker-compose.yml:44-45` | **False Positive** | Non-production placeholder strings used solely for ephemeral test/CI environments. Documented and allowlisted in `.gitleaks.toml`. |
| `SEC-004` | `Semgrep` | High (`ERROR`) | `javascript.node-crypto.security.gcm-no-tag-length.gcm-no-tag-length` in `server/src/services/cryptoService.js:56` (`createDecipheriv` without explicit `authTagLength`) | **Fixed** | Pinned `{ authTagLength: 16 }` on `createCipheriv` & `createDecipheriv` and added explicit 16-byte tag-length validation; covered by `// THREAT: T-CRYPTO-01` in `server/tests/securityBaseline.test.js`. |
| `SEC-005` | `check-headers.mjs` | High | Client Nginx container (`:5173`) missing `X-Content-Type-Options`, `X-Frame-Options`, `Strict-Transport-Security`, `Content-Security-Policy`, `Referrer-Policy` | **Fixed** | Added `client/nginx.conf` with `server_tokens off` and all required security headers; copied in `client/Dockerfile`; covered by `// THREAT: T-WEB-01` and `scripts/check-headers.mjs --strict`. |
| `SEC-006` | `Trivy` (server) | Critical / High | `node-tar` CVEs (`CVE-2026-26960`, `CVE-2026-29786`, `CVE-2026-31802`, `CVE-2026-59874`, `CVE-2026-73566`) in base image's global `npm` + Alpine OS CVEs | **Fixed** | Updated `server/Dockerfile` to run `apk upgrade --no-cache` and remove unused `npm`/`corepack` from the production runner image. Post-fix Trivy reports 0 HIGH/CRITICAL findings. |
| `SEC-007` | `Trivy` (client) | High | Alpine OS & `libxml2` (`CVE-2026-11979`, `CVE-2026-86138..86144`) CVEs in `nginx:1.27.4-alpine` | **Fixed** | Switched `client/Dockerfile` runner base to `nginx:alpine-slim` (drops unused XSLT/`libxml2` modules) + `apk upgrade --no-cache`. Post-fix Trivy reports 0 HIGH/CRITICAL findings (`alpine 3.24.4`). |
| `SEC-008` | `OWASP ZAP` | Low / Info | `Storable and Cacheable Content [10049]`, `CSP: Failure to Define Directive with No Fallback [10055]` (`form-action`), `Cross-Origin-Embedder-Policy Missing [90004]` | **Accepted / Scheduled** | Owner: Platform/Security. `COOP`/`COEP`/`CORP` and strict `form-action` CSP rollout are scheduled for Sub-phase 18.4 (two-step report-only -> enforce). Expiry: Sub-phase 18.4. |
| `SEC-009` | `CodeQL` | N/A | Local CLI unavailable on Windows | **Wired in CI** | Added `.github/workflows/codeql.yml` running `javascript-typescript` (`security-extended` suite) on push, PR, and weekly cron. |
