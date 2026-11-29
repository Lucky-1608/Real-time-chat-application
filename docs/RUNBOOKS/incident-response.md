# Security Incident Response Runbook

## 1. Suspected JWT Key or Mass Session Compromise
1. Run `npm run keys:rotate -- --type=jwt` (in `server/`) and persist the new `JWT_KEYRING_JSON` in Vault.
2. Bump the global `tokenEpoch` (`revokeAllSessionsEverywhere({ redis })` / increment `TOKEN_EPOCH` in Vault and `SET pulsechat:token_epoch <new>` in Redis).
3. Ensure `JWT_LEGACY_HS256_ACCEPT=false`.
4. Verify `GET /.well-known/jwks.json` serves the new `kid` and retire the compromised `kid`.

## 2. Suspected Encryption Key Compromise (`ENCRYPTION_KEY`)
1. Run `npm run keys:rotate -- --type=encryption` and update Vault (`ENCRYPTION_KEY_ID`, `ENCRYPTION_KEY`, `ENCRYPTION_PREVIOUS_KEYS`).
2. Run `npm run keys:reencrypt` to migrate all `User.twoFactor*`, `Report.noteEnc`, `PushSubscription.keysEnc`, `IncomingWebhook.secretEnc`, and `OutgoingWebhook.secretEnc` records.
3. Run `npm run keys:retire -- --type=encryption --kid=<compromised-kid>`.
4. Force-rotate affected incoming/outgoing webhook secrets and notify users to re-enroll 2FA if DB dump exposure is confirmed.

## 3. Suspected DB / Redis Credential Leak
1. Rotate the affected least-privilege credential (`pulsechat_app`, `pulsechat_audit`, `pulsechat_migrator`, or Redis ACL user) in Atlas/Redis and Vault immediately.
2. Verify `auditevents` integrity using the append-only `pulsechat_audit` pool and run `cd server && npm run db:verify-least-privilege`.

## 4. Account Takeover (ATO) Report
1. Suspend the account via `POST /api/v1/admin/users/:id/suspend` (revokes all active sessions and disconnects sockets).
2. Audit `auth.passkey_clone_suspected`, `auth.token_reuse`, `auth.login.failure`, and `auth.step_up` events for the user in `GET /api/v1/admin/audit`.
3. Require password reset + passkey/2FA re-verification before lifting suspension.
