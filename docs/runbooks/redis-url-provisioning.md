# REDIS_URL provisioning — first-time activation

> Companion: [`secret-rotation.md`](./secret-rotation.md) (PM2 hard-reset, file-based env push, compromise response) and [`redis-url-rotation.md`](./redis-url-rotation.md) (changing the value later).
> Code: `apps/worker/index.ts` (dormant vs active boot), `packages/shared/src/queue.ts` (`getQueueConnection()`, `getBullPrefix()`), `apps/web/lib/rate-limit/per-ip.ts` and `per-key.ts` (in-memory fallback), `apps/worker/test-utils/bullmq-harness.ts` (BullMQ test harness).

This is the **first-time provisioning procedure** for `REDIS_URL`. A fresh install runs without it; setting it activates four surfaces:

1. **BullMQ workers** (`apps/worker/index.ts`) — the `gdpr-erasure` and `cleanup-tokens` queues. Without `REDIS_URL` the worker boots into a heartbeat-only branch (log line `worker.dormant.no_redis_url`) and the queues are dormant.
2. **Per-IP rate limits** (`apps/web/lib/rate-limit/per-ip.ts`). Without Redis, each check is counted in the web process's memory: `kind: 'redis_unconfigured'` while under budget, `kind: 'limited'` past it. The counts are per process and reset on restart.
3. **Per-user rate limits** (`apps/web/lib/rate-limit/per-key.ts`). Same in-memory fallback.
4. **Scheduler crons that enqueue** (the daily `cleanup-tokens` cron). Without `REDIS_URL` the dispatcher fires but skips the enqueue; no cleanup runs.

Without Redis the rate limits are still enforced per process, so the portal is limited, not open.

This is **provisioning, not rotation**: there is no current value to swap out. For later changes use [`redis-url-rotation.md`](./redis-url-rotation.md). If `REDIS_URL` ever **leaks**, see §7 — Redis URLs contain the password inline.

---

## 1. Why there is no dual-key transition

The dual-key transition pattern in [`secret-rotation.md`](./secret-rotation.md) does not apply to `REDIS_URL`:

```
1. PROVISIONING, NOT ROTATION
   There is no "old value still verifying old state". Every consumer
   counts in memory or stays dormant while the var is unset. The
   transition is binary: absent → present.

2. NO PARALLEL-READ POSTURE
   Redis is stateful. Two Redis instances don't share rate-limit counters,
   queue jobs or BullMQ dedup keys. Provision once; on a later instance
   change, accept a brief cutover.
```

User-facing impact:

- **Rate limits**: before → per-process in-memory counts. After → the same thresholds, counted in Redis. Users see the same behavior or stricter, never more permissive.
- **BullMQ workers**: before → 0 jobs processed. After → jobs flow. The queues are fed by admin actions (GDPR erasure on `/admin/users`) and the daily `cleanup-tokens` cron.

There is no downtime beyond a PM2 hard-reset (one process restart per service).

---

## 2. Pre-flight

1. **Store the value safely.** Create an entry in your team's password manager (e.g. "REDIS_URL (production)"). Leave the value empty until Step 2.
2. **Prepare a local temp file outside the repo** for the in-flight `REDIS_URL` and `REDIS_KEY_PREFIX` values. Shred it afterwards.
3. **Decide where Redis runs.** Many managed hosts (Cloudways-style servers, for example) ship Redis pre-installed on the app server; otherwise install it or use a managed Redis service. If it is a billable add-on, confirm the cost before enabling it.
4. **Check the worker state.** SSH to the server and run `pm2 status`. Expected: `client-worker` online, stable memory, no restart loop. If it is crash-looping, fix that first — Redis will not fix it.
5. **Decide `REDIS_KEY_PREFIX`.** Every BullMQ queue and rate-limit key is written under this prefix (`getBullPrefix()` in `packages/shared/src/queue.ts`). The setup CLI sets it to your install slug. On hosts that enable **per-app Redis ACLs** (Cloudways-style servers do by default), the per-app Redis user may only touch keys matching `~<app-user>:*`; set `REDIS_KEY_PREFIX` to that app user name or every command fails with `NOPERM`.
6. **Set `maxmemory-policy` to `noeviction`.** BullMQ requires it; an evicting policy (e.g. `allkeys-lfu`, a common host default) silently drops job state under memory pressure:

   ```bash
   redis-cli -u "$REDIS_URL" CONFIG GET maxmemory-policy
   # if not noeviction:
   redis-cli -u "$REDIS_URL" CONFIG SET maxmemory-policy noeviction
   redis-cli -u "$REDIS_URL" CONFIG REWRITE
   ```

   If your Redis user lacks `CONFIG` permission, ask your host or set it in `redis.conf`.

---

## 3. Provisioning (6 steps)

Placeholders: `<deploy-user>@<your-server-ip>` is your SSH target and `<app-path>` the application directory. The deploy workflow rsyncs code to `<app-path>/public_html`; `ecosystem.config.js` reads env from `<app-path>/private_html/.env.production`.

### Step 1 — Get the Redis connection details

From your host panel or Redis install, collect the **host** (usually `127.0.0.1` when Redis runs on the app server), **port** (default `6379`), **user** (if ACLs are enabled) and **password**. Write them to your local temp file, never to chat.

### Step 2 — Construct `REDIS_URL`

The IORedis URL shape:

```
redis://<USER>:<PASSWORD>@<HOST>:<PORT>/<DB>
```

Leave `<USER>` empty (`redis://:<PASSWORD>@...`) if Redis has no ACL user. Typical single-server example:

```
REDIS_URL=redis://<USER>:<PASSWORD>@127.0.0.1:6379/0
REDIS_KEY_PREFIX=<prefix>
```

> **The URL contains the password verbatim — treat it as a secret.** Never paste it into chat, tickets or screenshots (see the hygiene rules in [`secret-rotation.md`](./secret-rotation.md)).

Save the value in your password manager.

### Step 3 — Server-side smoke test (before touching env)

Upload the temp file with `scp` to `/tmp/redis-temp.env`, then confirm Redis is reachable from the app server:

```bash
ssh <deploy-user>@<your-server-ip> 'bash -s' <<'REMOTE'
set -euo pipefail
set -a; source /tmp/redis-temp.env; set +a
redis-cli -u "$REDIS_URL" PING
redis-cli -u "$REDIS_URL" INFO server | head -20
REMOTE
```

Expected: `PING` → `PONG`; `INFO server` shows a version, uptime and `role:master`. Anything else: stop and recheck the URL.

> Source the value from a file rather than typing the password into a here-doc or command line — those end up in shell history.

### Step 4 — Add the lines to `.env.production`

Use the file-based push pattern from [`secret-rotation.md`](./secret-rotation.md). With the `REDIS_URL=` and `REDIS_KEY_PREFIX=` lines in `/tmp/redis-temp.env`:

```bash
ssh <deploy-user>@<your-server-ip> 'bash -s' <<'REMOTE'
set -euo pipefail
ENV=<app-path>/private_html/.env.production
TS=$(date +%s)
md5sum "$ENV"                                        # before
cp "$ENV" "${ENV}.bak.${TS}"; chmod 600 "${ENV}.bak.${TS}"
cp "$ENV" /tmp/env.new; chmod 600 /tmp/env.new
sed -i '/^REDIS_URL=/d; /^REDIS_KEY_PREFIX=/d' /tmp/env.new
[ -n "$(tail -c1 /tmp/env.new)" ] && echo "" >> /tmp/env.new
tr -d '\r' < /tmp/redis-temp.env >> /tmp/env.new     # strip CRLF
mv /tmp/env.new "$ENV"
chmod 600 "$ENV"
shred -u /tmp/redis-temp.env
md5sum "$ENV"                                        # after (must differ)
grep -nE '^REDIS_(URL|KEY_PREFIX)=' "$ENV" | sed 's/=.*/=<REDACTED>/'
REMOTE
```

### Step 5 — Hard-reset PM2 (all three processes)

Web, worker and scheduler all read `REDIS_URL` and `REDIS_KEY_PREFIX` at boot. Restart them together, and never with `pm2 reload` (it can keep stale env; see [`secret-rotation.md`](./secret-rotation.md)).

```bash
ssh <deploy-user>@<your-server-ip> 'bash -s' <<'REMOTE'
set -euo pipefail
export NVM_DIR=$HOME/.nvm; source $NVM_DIR/nvm.sh
cd <app-path>/public_html
for SVC in client-web client-worker client-scheduler; do
  echo "old $SVC pid: $(pm2 pid "$SVC")"
  pm2 delete "$SVC"
done
pm2 start ecosystem.config.js
pm2 save
sleep 3
for SVC in client-web client-worker client-scheduler; do
  PID=$(pm2 pid "$SVC")
  echo "new $SVC pid: $PID"
  # key names only, never values
  tr '\0' '\n' < /proc/$PID/environ | cut -d= -f1 | grep -E '^REDIS_(URL|KEY_PREFIX)$' \
    || { echo "$SVC missing Redis env"; exit 1; }
done
REMOTE
```

### Step 6 — End-to-end smoke

**6a. Rate-limit counts land in Redis.** Pick a low-cost surface such as the force-reauth request on `/account/security` (per-user limit `ACCOUNT_SECURITY_REQUEST_MAX_PER_DAY` = 5 per 24h) and submit it 6 times as one test user. Request 6 should be refused with a retry-after. The in-memory fallback also limits request 6, so also confirm the counter exists in Redis:

```bash
redis-cli -u "$REDIS_URL" --scan --pattern '*force_reauth:rate:*'
```

and that Sentry shows no `redis_unconfigured` outcomes after Step 5.

**6b. Worker is active.**

```bash
ssh <deploy-user>@<your-server-ip> 'pm2 logs client-worker --nostream --lines 50'
```

Expected: `worker.bullmq.started` for `gdpr-erasure` and `cleanup-tokens`, and no `worker.dormant.no_redis_url` from the latest start.

**6c. Cron → queue → worker round trip.** On `/admin/scheduler-crons`, trigger `cleanup-tokens` ("Trigger now"; low blast radius). Within a few seconds a `cron.cleanup_tokens.completed` row should appear in `/admin/audit-log`, and `/admin/queues` should show the job completed.

---

## 4. What to watch afterwards

| Surface               | Check                                                                                                                                                                                |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Per-IP rate limits    | Budgets in `packages/shared/src/per-ip-rate-limit.ts` (sign-in, password reset, 2FA confirm flows, admin set-password). Expect zero `redis_unconfigured` outcomes in the first hour. |
| Per-user rate limits  | Same — watch for `redis_unconfigured`.                                                                                                                                               |
| Rate-limit thresholds | Counts are now shared and survive restarts, so a wrong threshold or window shows up as real refusals. Watch `kind: 'limited'` for the first 24h.                                     |
| Queues                | `/admin/queues` for failed or dead-lettered jobs.                                                                                                                                    |

---

## 5. Rollback

### 5a. Unset REDIS_URL

Every consumer has an explicit no-Redis path, so removing the variable returns the portal to its pre-provisioning behavior:

```bash
ssh <deploy-user>@<your-server-ip> 'bash -s' <<'REMOTE'
set -euo pipefail
ENV=<app-path>/private_html/.env.production
cp "$ENV" "${ENV}.bak.rollback.$(date +%s)"
sed -i '/^REDIS_URL=/d' "$ENV"
chmod 600 "$ENV"
md5sum "$ENV"
REMOTE
```

Then re-run Step 5. Jobs already in Redis stay there, so re-provisioning later picks up where rollback left off.

### 5b. Fallback behavior by surface

| Surface                              | When `REDIS_URL` is unset                                                        | Risk                                                                                                                                                |
| ------------------------------------ | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/web/lib/rate-limit/per-ip.ts`  | Counted in process memory (`redis_unconfigured` under budget, `limited` past it) | Limits still apply, but counts are per process and reset on restart.                                                                                |
| `apps/web/lib/rate-limit/per-key.ts` | Same in-memory fallback                                                          | Same.                                                                                                                                               |
| `apps/worker/index.ts`               | Heartbeat-only (no jobs processed)                                               | Callers check `REDIS_URL` before enqueueing, so GDPR-erasure and cleanup jobs do not run.                                                           |
| `cleanup-tokens` cron                | Dispatcher fires, enqueue skipped                                                | Stale rows in `account_security_tokens`, `user_2fa_recovery_codes` and `user_2fa_email_otp_secrets` accumulate. They stay valid; no integrity risk. |

---

## 6. Record the change

In your change log note the date, who did it, the Redis host type, smoke results 6a–6c, and the backup file name (`.env.production.bak.<TS>`; shred it after 7 days). Never record the value itself.

---

## 7. Compromise response (URL leak)

If `REDIS_URL` reaches a shared surface:

1. Reset the Redis user's password (host panel, or `ACL SETUSER` / `requirepass` on a self-managed Redis).
2. Rebuild the URL with the new password.
3. Push it via Steps 4–5.
4. Run the Step 6 smoke tests.
5. Record the event as a compromise; treat the old value as burned. Don't try to scrub it from chat or screenshots.

Full procedure: [`redis-url-rotation.md`](./redis-url-rotation.md) §6.

---

## 8. Footguns

- **Per-app Redis ACL** — on hosts with per-app ACLs, keys must start with the app user's name. Without the matching `REDIS_KEY_PREFIX`, BullMQ and rate-limit writes fail with `NOPERM`. (Pre-flight 5.)
- **Eviction policy** — any policy other than `noeviction` can silently drop BullMQ job state. (Pre-flight 6.)
- **Prefix drift between processes** — web, worker and scheduler each read `REDIS_KEY_PREFIX` at boot. If only some are restarted after a change, producers and the worker use different keyspaces (silent split-brain). Restart all three and check `/proc/<pid>/environ` (Step 5).
- **Staging vs production prefix** — if staging is a separate app with its own Redis user, its prefix differs. Confirm the target before pushing env.
- **URL contains the password** — never echo `$REDIS_URL`. (Step 2.)
- **`redis-cli` without `-u`** — connects to `localhost:6379` with no password and returns `NOAUTH`, which looks like a failure. Always pass `-u "$REDIS_URL"`.
- **`pm2 reload` keeps stale env** — always `pm2 delete` then `pm2 start ecosystem.config.js`.
- **Crash-looping worker** — Redis will not fix a worker that is already failing; investigate first.

---

## 9. Optional follow-ups

- Alert on the Redis connection-error rate. Each `redis_unreachable` is captured in Sentry, but there is no rate metric, and the in-memory fallback can mask a flapping connection.
- If per-user traffic grows very large, consider a sliding-window-counter pattern instead of the current sorted-set approach.
