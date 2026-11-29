# Key Rotation & Emergency Revocation Runbook

## 1. EdDSA Migration Rollout & Rollback (`HS256` -> `EdDSA`)
1. **Step 1 (Dual-Accept):** Deploy with `JWT_LEGACY_HS256_ACCEPT=true`. New logins/refreshes issue `EdDSA` (`Ed25519`) tokens with `kid`, `iss`, `aud`, `jti`, and `epoch`. Legacy `HS256` tokens remain accepted up to their 15m TTL and increment the Prometheus counter `chat_legacy_hs256_tokens_total`.
2. **Step 2 (Enforce):** Once `rate(chat_legacy_hs256_tokens_total[15m]) == 0` (minimum 20 minutes after rollout), set `JWT_LEGACY_HS256_ACCEPT=false` and remove `JWT_SECRET` from Vault.
3. **Rollback:** If an older service/client fails verification during Step 2, set `JWT_LEGACY_HS256_ACCEPT=true` (requires `JWT_SECRET` still present during the rollback window).

---

## 2. Scheduled Key Rotation (Zero Downtime)
1. **JWT Signing Keys (`type=jwt`):**
   - Run `npm run keys:rotate -- --type=jwt` to generate a new `active` Ed25519 keypair and demote the prior key to `verify-only`.
   - Persist the updated `JWT_KEYRING_JSON` in Vault and trigger `refreshSecrets()` / rolling reload.
   - `/.well-known/jwks.json` immediately publishes both `active` and `verify-only` public keys (`Cache-Control: public, max-age=300`).
   - Wait at least `ACCESS_TOKEN_TTL + 5m` (20 minutes) so all tokens signed with the old `kid` expire.
   - Retire the old key: `npm run keys:retire -- --type=jwt --kid=<old-kid>`.
2. **Field Encryption Keys (`type=encryption`):**
   - Run `npm run keys:rotate -- --type=encryption` and persist `ENCRYPTION_KEY_ID`, `ENCRYPTION_KEY`, and `ENCRYPTION_PREVIOUS_KEYS` in Vault.
   - Run the re-encryption job: `npm run keys:reencrypt` (migrates `User.twoFactor*`, `Report.noteEnc`, `PushSubscription.keysEnc`, `IncomingWebhook.secretEnc`, `OutgoingWebhook.secretEnc`).
   - Retire the old key: `npm run keys:retire -- --type=encryption --kid=<old-kid>` (CLI refuses if any DB document still uses `<old-kid>`).
3. **Session Pepper & Webhook Secrets (`type=pepper`, `type=webhook`):**
   - Rotate with `npm run keys:rotate -- --type=<pepper|webhook>`, keep the previous secret in `verify-only` for the overlap window, then run `npm run keys:retire`.

---

## 3. Emergency Rotation (Suspected Key or Token Compromise)
1. **Rotate immediately:** Generate and deploy a new `active` key (`npm run keys:rotate -- --type=jwt`, and `encryption` if DB/host was exposed).
2. **Bump Token Epoch & Revoke All Sessions:**
   - Invoke `revokeAllSessionsEverywhere({ redis })` (or increment `TOKEN_EPOCH` in Vault + `SET pulsechat:token_epoch <new>` in Redis + mark all active `Session` records `revokedAt = now`).
   - All existing `EdDSA` access tokens with `epoch < currentEpoch` are rejected immediately on REST and Socket.io without waiting 15 minutes.
3. **Disable Legacy Path:** Ensure `JWT_LEGACY_HS256_ACCEPT=false`.
4. **Re-encrypt & Retire:** If `ENCRYPTION_KEY` was compromised, run `npm run keys:reencrypt` and then `npm run keys:retire -- --type=encryption --kid=<compromised-kid>`, and force-reset affected 2FA/webhook secrets.
