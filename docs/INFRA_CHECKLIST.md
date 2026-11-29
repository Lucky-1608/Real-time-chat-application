# Infrastructure Security Checklist

Items that cannot be mutated directly from application code are tracked here alongside CLI/IaC verification commands.

| Area | Requirement | Verification Command |
| :--- | :--- | :--- |
| **MongoDB Atlas TLS** | Enforce TLS 1.2+ on all client connections (`mongodb+srv://` or `?tls=true`) | `mongosh "$MONGO_URI" --eval "db.runCommand({ connectionStatus: 1 }).authInfo"` |
| **MongoDB Atlas Network** | Restrict IP Access List to VPC/NAT egress IPs or AWS/GCP PrivateLink (never `0.0.0.0/0` in prod) | `atlas accessLists list --projectId "$ATLAS_PROJECT_ID" --output json` |
| **MongoDB Least Privilege** | Separate `pulsechat_app`, `pulsechat_audit`, `pulsechat_migrator`, and `pulsechat_readonly` users | `cd server && npm run db:verify-least-privilege` |
| **MongoDB Indexes** | `autoIndex` disabled in prod; indexes created only via migration user | `cd server && npm run migrate:indexes` |
| **Redis ACL & TLS** | Separate ACL users (`pulse_cache`, `pulse_queue`, `pulse_ratelimit`, `pulse_socket`), `rediss://` in prod, `FLUSHALL`/`CONFIG`/`DEBUG`/`KEYS` disabled | `redis-cli -u "$REDIS_SOCKET_URL" FLUSHALL` (must return `NOPERM`) |
| **Redis Network** | Bind to `127.0.0.1` / private VPC subnet only; no public internet exposure | `ss -tlnp \| grep 6379` (must not listen on `0.0.0.0` publicly) |
| **GitHub Branch Protection** | Require PR reviews, passing `ci.yml` + `codeql.yml`, and signed commits on `master`/`main` | `gh api repos/:owner/:repo/branches/master/protection` |
