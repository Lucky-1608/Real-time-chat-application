# Passkeys (WebAuthn), Step-Up Auth & Account Recovery Runbook

## 1. WebAuthn RP ID & Origin Configuration
- **RP ID Gotcha:** WebAuthn binds credentials to `rpID`, which MUST be the registrable domain (or a suffix) of the **client origin** running `navigator.credentials` in the browser — even when the API is hosted on a separate subdomain (e.g. `api.pulsechat.example` serving `app.pulsechat.example`).
- Set `WEBAUTHN_RP_ID=pulsechat.example` (shared parent domain) and `WEBAUTHN_EXPECTED_ORIGINS=https://app.pulsechat.example`.
- **Scope Note:** Mobile native passkeys (Android Credential Manager / iOS ASAuthorization) are **out of scope**; mobile continues to use the native OAuth/token flow.

## 2. Step-Up Auth Two-Step Rollout & Rollback
1. **Step 1 (Dual-Accept / Report-Only):** Deploy with `STEP_UP_ENFORCE=false`. Any request that supplies `X-Step-Up-Token` is strictly verified for `sub`, `sid`, `purpose`, and `exp` (5m TTL); requests without the header continue to work while clients roll out the step-up prompt.
2. **Step 2 (Enforce):** Set `STEP_UP_ENFORCE=true` so all sensitive actions (`passkey:register`, `passkey:delete`, `2fa:enable`, `2fa:disable`, `password:change`, `account:delete`, `account:export`, etc.) require a fresh `POST /api/v1/auth/step-up` token.
3. **Rollback:** Flip `STEP_UP_ENFORCE=false` without redeploying code.
