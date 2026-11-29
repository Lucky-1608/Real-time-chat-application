# Browser, Cookie & Transport Hardening Runbook

All browser-enforced controls in Sub-phase 18.4 roll out in two steps with feature flags and zero-code rollback:

| Control | Step 1 (Dual / Report-Only) | Step 2 (Enforce) | Rollback |
| :--- | :--- | :--- | :--- |
| **Cookie Prefixes** | `COOKIE_PREFIX_MODE=dual` (writes `__Secure-*`, accepts both `__Secure-*` and legacy cookies) | `COOKIE_PREFIX_MODE=enforced` (rejects unprefixed cookies) | Set `COOKIE_PREFIX_MODE=dual` |
| **Trusted Types** | `TRUSTED_TYPES_MODE=report-only` (emits `Content-Security-Policy-Report-Only`, increments `chat_csp_violations_total`) | `TRUSTED_TYPES_MODE=enforce` (blocks non-TrustedType DOM sinks) | Set `TRUSTED_TYPES_MODE=report-only` |
| **Cross-Origin Isolation** | `CROSS_ORIGIN_ISOLATION_MODE=report-only` (emits `COOP: same-origin`, `CORP: same-origin`, `COEP-Report-Only: credentialless`) | `CROSS_ORIGIN_ISOLATION_MODE=enforce` | Set `CROSS_ORIGIN_ISOLATION_MODE=report-only` |
