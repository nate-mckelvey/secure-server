# REDIS_URL rotation — single-cutover playbook

> Companion: [`secret-rotation.md`](./secret-rotation.md) (parent runbook; its dual-key transition pattern does **not** apply here — see §1) and [`redis-url-provisioning.md`](./redis-url-provisioning.md) (first-time activation; this runbook is the swap-path variant).
> Code: `apps/worker/index.ts` (BullMQ workers), `packages/shared/src/queue.ts` (`getQueueConnection()`, `getBullPrefix()`), `apps/web/lib/rate-limit/per-ip.ts` and `per-key.ts` (in-memory fallback), and the `cleanup-tokens` scheduler cron.
>
> This applies once Redis is provisioned per [`redis-url-provisioning.md`](./redis-url-provisioning.md).

`REDIS_URL` is the IORedis connection string to the production Redis (for example `redis://<USER>:<PASSWORD>@127.0.0.1:6379/0` when Redis runs on the app server). Rotation happens along one of two axes:

- **Case A — Password reset on the SAME Redis instance.** Reset the Redis user's password → new `REDIS_URL`, same host/port/db. **The default path; in-flight BullMQ jobs and rate-limit counters survive** (the data is unchanged; only authentication changes).
- **Case B — Migration to a DIFFERENT Redis instance.** Rare (host change, server migration, dedicated Redis). In-flight state is **not** preserved; requires a queue drain and coordinated cutover.

Both share the same pre-flight and rollback shape. If `REDIS_URL` is **definitively** compromised (the URL contains the password), rotate immediately per §6.

Placeholders below: `<deploy-user>@<your-server-ip>` is your SSH target, `<app-path>` the application directory (code in `<app-path>/public_html`, env in `<app-path>/private_html/.env.production`).

---

## 1. Why no dual-key transition

```
REDIS_URL identifies WHICH Redis instance to connect to and WHO is
authenticating. A "primary URL, fall back to secondary URL" pattern would
need two connections at once and reconciliation on every read/write
(rate-limit counters and BullMQ job state each live in ONE keyspace; a
split would silently diverge).

Case A (password reset, same instance):
  - The data is unchanged.
  - Old connections get NOAUTH on their next command; the restarted
    processes connect with the new URL.
  - Cutover is one env-var swap + PM2 hard-reset (seconds; queue state
    preserved).

Case B (different instance):
  - Two independent instances don't share state.
  - Drain the queues, swap, accept that rate-limit counters reset (they
    are TTL'd anyway) and that in-flight jobs on the old instance are
    lost or must be re-enqueued by hand.
```

User-facing impact at cutover:

- **Rate limits**: during the brief restart, failed Redis checks fall back to per-process in-memory counts; Redis-backed counting resumes after restart.
- **BullMQ workers**: brief reconnect. Case A: in-flight jobs continue. Case B: jobs on the old instance are stranded; the new instance starts empty.
- **`cleanup-tokens` cron**: the next firing after restart runs normally.
- **Sessions**: unaffected — `REDIS_URL` is independent of `AUTH_SECRET`.

---

## 2. Pre-flight

1. **Confirm the reason.** On-suspicion (the value reached a shared surface), staff change (someone with host-panel access left), compromise (see §6), scheduled hygiene, or Case B (instance migration). All but the last use Case A.
2. **Open your password manager** entry for `REDIS_URL (production)`.
3. **Open your host panel** (or Redis admin access) and confirm you are on the **production** app, not staging. If staging has its own Redis user, its credentials and prefix differ.
4. **Prepare a local temp file outside the repo** for the new value.
5. **Know what depends on Redis:**
   - BullMQ workers (`gdpr-erasure`, `cleanup-tokens`).
   - Per-IP rate limits (`apps/web/lib/rate-limit/per-ip.ts`).
   - Per-user rate limits (`apps/web/lib/rate-limit/per-key.ts`).
   - The `cleanup-tokens` scheduler cron, which enqueues to BullMQ.
6. **Check for in-flight work.** On `/admin/queues`, confirm no active jobs (for Case B especially). `cleanup-tokens` fires daily at 02:30 ET; schedule the cutover away from it.
7. **Confirm `REDIS_KEY_PREFIX`.** Case A keeps it (same Redis user). Case B may change it if the new Redis has a different per-app ACL user — see §3b Step 2.
8. **Pick a low-traffic window.** Users are not logged out, but Case B can lose in-flight jobs.
9. **Record the current env checksum**: `ssh <deploy-user>@<your-server-ip> 'md5sum <app-path>/private_html/.env.production'`.

---

## 3a. Case A rotation (password reset, same instance)

### Step 1 — Reset the Redis password

In your host panel (on a Cloudways-style server: Application Settings → Services → Redis → reset password), or on a self-managed Redis with `ACL SETUSER <user> resetpass ><new-password>` (or `requirepass` in `redis.conf`).

Most hosts invalidate the old password **immediately** — there is no overlap window. Copy the new password straight into your temp file.

> Never paste the password into chat or any shared surface; scroll a panel's reveal off-screen before any screenshot.

> **Window opens here.** Until Step 3 completes, the running processes use the old password and every Redis command fails with `NOAUTH`. IORedis retries with backoff; expect a brief `bullmq_error` spike in Sentry. Move quickly through Steps 2–3.

### Step 2 — Build the new `REDIS_URL`

Same user, host, port and db; new password:

```
REDIS_URL=redis://<USER>:<NEW_PASSWORD>@127.0.0.1:6379/0
```

`REDIS_KEY_PREFIX` is unchanged — leave it out of this push.

### Step 3 — Push to `.env.production` and hard-reset PM2

Use the surgical-replace push from [`secret-rotation.md`](./secret-rotation.md), deleting the existing line before appending the new one:

```bash
sed -i.preroll '/^REDIS_URL=/d' /tmp/env.new
tr -d '\r' < /tmp/portal-update.txt >> /tmp/env.new
```

Then restart **all three** processes together so none keeps the old URL:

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
  NEWPID=$(pm2 pid "$SVC")
  echo "new $SVC pid: $NEWPID"
  tr '\0' '\n' < /proc/$NEWPID/environ | cut -d= -f1 | grep -E '^(REDIS_URL|REDIS_KEY_PREFIX)$'
done
REMOTE
```

Expected: three new PIDs; each process environment lists both `REDIS_URL` and `REDIS_KEY_PREFIX` (names only — never echo values).

### Step 4 — Verify connectivity

```bash
ssh <deploy-user>@<your-server-ip> 'bash -s' <<'REMOTE'
set -a; source <app-path>/private_html/.env.production; set +a
redis-cli -u "$REDIS_URL" PING
redis-cli -u "$REDIS_URL" DBSIZE
REMOTE
```

Expected: `PONG`, and a `DBSIZE` similar to before the rotation (Case A keeps the data). If `PING` returns `NOAUTH`, the new password did not reach the env file or the processes — recheck Step 3 (and make sure you used `delete` + `start`, not `reload`).

### Step 5 — Smoke test

Same checks as [`redis-url-provisioning.md`](./redis-url-provisioning.md) Step 6:

- **5a — Rate limits still enforced.** Submit a low-cost rate-limited request (e.g. force-reauth on `/account/security`, 5 per user per 24h) 6 times as one test user; request 6 is refused. In Case A, earlier counts survive, so it may be refused sooner.
- **5b — Worker active.** `pm2 logs client-worker --nostream --lines 50` shows `worker.bullmq.started` for both queues and no `worker.dormant.no_redis_url`.
- **5c — Cron round trip.** Trigger `cleanup-tokens` on `/admin/scheduler-crons`; a `cron.cleanup_tokens.completed` row lands in `/admin/audit-log` and the job completes on `/admin/queues`.

### Step 6 — Clean up

- Update the password-manager entry; delete the old value (it no longer authenticates and is only a leak risk).
- Shred the local temp file.
- Record the rotation in your change log (date, who, reason, case A/B, smoke results). Never record the value.

---

## 3b. Case B rotation (new Redis instance)

1. **Provision the new instance** per [`redis-url-provisioning.md`](./redis-url-provisioning.md) Steps 1–3 (connection details, URL, server-side `PING`). Apply `maxmemory-policy noeviction` on it (provisioning pre-flight 6) — a new instance usually starts with the host default.
2. **Decide the prefix.** If the new Redis has a different per-app ACL user, `REDIS_KEY_PREFIX` must change in the same push. Record the decision.
3. **Drain the old instance.** Stop triggering new work, then wait until `/admin/queues` shows no waiting or active jobs (or watch `pm2 logs client-worker`).
4. **Snapshot the old instance** for later comparison: `redis-cli -u "$OLD_REDIS_URL" SAVE`.
5. **Push the new `REDIS_URL`** (and `REDIS_KEY_PREFIX` if it changed) using the surgical replace in §3a Step 3, deleting both old lines when both change.
6. **Hard-reset PM2** as in §3a Step 3.
7. **Verify** `redis-cli -u "$NEW_REDIS_URL" DBSIZE` starts near 0 and grows as work arrives, while `redis-cli -u "$OLD_REDIS_URL" DBSIZE` stops growing.
8. **Smoke test** per §3a Step 5 and watch Sentry for `bullmq_error` for 30 minutes. After 24h with no writes to the old instance, decommission it.

> Case B accepts in-flight job loss. Rate-limit counters reset (no functional impact). Any business-critical job stranded on the old instance must be re-run by hand (for example, re-request a GDPR erasure from `/admin/users`). Note it in your change log.

---

## 4. Rollback

If §3a Step 4 or Step 5 fails:

1. **Restore the env file** from the backup the surgical-replace push left behind:
   ```bash
   ssh <deploy-user>@<your-server-ip> 'bash -s' <<'REMOTE'
   set -euo pipefail
   ENV=<app-path>/private_html/.env.production
   LATEST_BAK=$(ls -1t "${ENV}.bak."* | head -n1)
   cp "$LATEST_BAK" "$ENV"
   chmod 600 "$ENV"
   md5sum "$ENV" "$LATEST_BAK"
   REMOTE
   ```
2. **Case A caveat:** the old password was invalidated in Step 1, so restoring the old env value will **not** restore connectivity. The practical path is roll-forward: reset the password again, push that value, restart.
3. **Case B:** restore the env to the old `REDIS_URL` and restart. The old instance is still running (you have not decommissioned it); new enqueues resume there.
4. **Hard-reset PM2** as in §3a Step 3.
5. **Re-verify** per §3a Step 4.

Write up what failed (which case, which step, symptoms, mitigation) in your incident notes.

---

## 5. Smoke test for Case B

Use §3a Step 5. Only the expected `DBSIZE` differs: Case B starts near 0 on the new instance.

---

## 6. Compromise path

If `REDIS_URL` is definitively compromised (committed to a public repo, leaked to a third party, pasted into chat or a screenshot), an attacker can read rate-limit counters, tamper with BullMQ jobs and read anything the app writes to Redis.

1. **Run Case A immediately**, ignoring the low-traffic-window guidance.
2. **Reset the password first** (§3a Step 1). This cuts off the leaked URL at once; accept the short `NOAUTH` window as the cost.
3. **Push the new URL** (§3a Step 3) as fast as possible.
4. **Audit Redis** after rotation: `redis-cli -u "$REDIS_URL" --scan --pattern '*' | head -100`. Every key should start with your `REDIS_KEY_PREFIX`; unfamiliar key patterns may indicate attacker activity. Check `/admin/queues` for jobs you don't recognise.
5. **Update the password manager, record the event and write an incident note** (leak surface, timeline, blast radius, mitigations).

A brief `bullmq_error` and `redis_unconfigured` spike in Sentry during cutover is expected.

---

## 7. Footguns

The universal footguns in [`secret-rotation.md`](./secret-rotation.md) and the provisioning footguns in [`redis-url-provisioning.md`](./redis-url-provisioning.md) §8 also apply.

| Footgun                               | Symptom                                                                                                             | Fix                                                                                                     |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| **Password reset is irreversible**    | The host invalidates the old password at once and won't show it again, so "roll back to the old URL" is impossible. | Roll forward instead (§4). Move quickly through §3a Steps 2–3.                                          |
| **In-flight job loss on migration**   | Case B strands jobs on the old instance.                                                                            | Drain first (§3b Step 3); re-run any critical job by hand.                                              |
| **Prefix drift on rotation**          | Case B with a new ACL user but the old prefix → `NOPERM` on every command.                                          | Decide the prefix in §3b Step 2; confirm both vars reach all three processes via `/proc/<pid>/environ`. |
| **Staging vs production target**      | Production credentials pushed to staging (or vice versa) → `NOPERM` or `NOAUTH`.                                    | Confirm the target app before §3a Step 1.                                                               |
| **`pm2 reload` keeps stale env**      | `PING` succeeds from the shell but the app gets `NOAUTH`.                                                           | Always `pm2 delete` + `pm2 start ecosystem.config.js` + `pm2 save`.                                     |
| **Partial restart**                   | Only `client-web` restarted; producers and worker hold different URLs → split-brain.                                | Restart all three together (the loop in §3a Step 3).                                                    |
| **URL contains the password**         | Pasting the URL anywhere (chat, Sentry tag, audit payload) leaks the password.                                      | Never echo `$REDIS_URL`; source the env file and use it directly.                                       |
| **Cron during cutover**               | A cron firing mid-restart sees no `REDIS_URL` and returns early.                                                    | Schedule between firings; the next tick recovers.                                                       |
| **NOAUTH reconnect storm**            | Between password reset and restart, every Redis command fails; Sentry breadcrumbs spike.                            | Expected; keep the window short.                                                                        |
| **Eviction policy on a new instance** | Case A keeps `maxmemory-policy noeviction`; a new instance (Case B) usually defaults to an evicting policy.         | Re-apply `noeviction` in §3b Step 1.                                                                    |
| **`redis-cli` without `-u`**          | Connects to `localhost:6379` with no auth and returns `NOAUTH`, so a successful rotation looks failed.              | Always pass `-u "$REDIS_URL"`.                                                                          |

---

## 8. FAQ

**Why no dual-Redis transition like the TOTP key's dual-key window?**
Redis is stateful; two instances don't share state. See §1.

**Does Case A really preserve in-flight jobs?**
Yes. A password reset changes only authentication; job streams, delayed jobs and rate-limit keys all survive. Compare `DBSIZE` before and after.

**What about TTLs on rate-limit keys?**
Stored with the keys. Case A keeps them; Case B loses them, and the rolling windows refill within 24h.

**Does this need a deploy?**
No. Each process reads `REDIS_URL` at boot; the PM2 hard-reset is the only step.

**What if `REDIS_URL` and `REDIS_KEY_PREFIX` change together?**
Treat it as Case B: all writes land under a new prefix and the old keys are stranded. Drain first, apply `noeviction`, and clean up the old-prefix keys afterwards.

---

## 9. Test coverage

The rotation itself is a manual operation. Related automated coverage:

- BullMQ queue behavior: `apps/worker/src/orchestrators/*.bullmq.integration.test.ts` (`gdpr-erasure`, `cleanup-tokens`), using `apps/worker/test-utils/bullmq-harness.ts`.
- Rate-limit in-memory fallback: `apps/web/lib/rate-limit/*.test.ts`.

§3a Step 5 is the canonical verification.
