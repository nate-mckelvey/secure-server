# PM2 startup on server reboot — supervision survival playbook

> Companion: [`secret-rotation.md`](./secret-rotation.md) §1.3 (PM2 restart discipline after env changes); placeholders like `<ssh-user>` and `<app-path>` are defined in its introduction.
> Source of truth: the `pm2 startOrReload` + `pm2 save` lines and the "@reboot cron present" check in `.github/workflows/deploy-production.yml`; process definitions in `ecosystem.config.js`.

This runbook covers how the portal's PM2-managed processes (`client-web`, `client-worker`, `client-scheduler`) come back after the **server reboots**. It is not a deploy runbook — it is a one-time setup plus a standing check that PM2 auto-resurrects every process when the machine restarts.

If you need to recover **right now** from a reboot-induced outage, SSH in and run `pm2 resurrect` (after sourcing nvm — see §3), then install the boot hook per §3.

---

## 1. The failure this prevents

PM2 is a user-space daemon. When the server reboots, the daemon dies with it. Unless something starts PM2 again at boot, **every portal process stays down until an operator notices**:

- `https://portal.example.com/` and `/api/health` return 5xx from the web server (Apache/Nginx has no upstream Node process).
- `pm2 list` over SSH shows a freshly spawned daemon with **zero processes**.
- No `cron.*` rows appear in `audit_log` for the outage window (the scheduler is down, so no cron ticks).
- `~/.pm2/dump.pm2` is still intact — recovery is a single `pm2 resurrect` away, but nothing calls it.

Managed hosts reboot servers for maintenance without warning, so this must be set up before go-live.

---

## 2. Choosing a boot hook

PM2's standard answer is `pm2 startup`, which generates a systemd unit so the daemon resurrects on boot:

```sh
sudo env PATH=$PATH:$HOME/.nvm/versions/node/<node-version>/bin \
  pm2 startup systemd -u <ssh-user> --hp $HOME
```

**If you have root/sudo on the server, use this** (and run `pm2 save` afterwards). It is the most robust option.

Many managed hosts — for example a Cloudways-style managed server — give the application SSH user no passwordless `sudo`. In that case the options are:

| Path                                               | Status                                                                                    |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `sudo pm2 startup systemd ...`                     | **Blocked** without sudo.                                                                 |
| `systemctl --user` unit + `loginctl enable-linger` | **Blocked** — `loginctl enable-linger` also needs root.                                   |
| `~/.profile` / `~/.bashrc`                         | **Wrong scope** — only runs at interactive login; a reboot does not start an SSH session. |
| Ask the host's support to install a systemd unit   | Possible, but slow and creates an ongoing support dependency.                             |
| **User `@reboot` cron**                            | **Recommended** — runs at boot, needs no sudo, fully under your control.                  |

The deploy workflow assumes the `@reboot` cron approach and warns on every deploy when it is missing (§5.1).

---

## 3. The @reboot cron — installation

The cron entry looks like this (with your home directory expanded to an absolute path):

```
@reboot /bin/bash -lc "source /home/<user>/.nvm/nvm.sh && pm2 resurrect >> /home/<user>/.pm2/reboot-resurrect.log 2>&1"
```

To install (or reinstall after `crontab -r`):

```sh
ssh -i ~/.ssh/portal_deploy <ssh-user>@<your-server-ip>

# On the server — $HOME is expanded now, so the cron line gets absolute paths:
{ crontab -l 2>/dev/null; \
  echo "@reboot /bin/bash -lc \"source $HOME/.nvm/nvm.sh && pm2 resurrect >> $HOME/.pm2/reboot-resurrect.log 2>&1\""; \
} | crontab -

# Verify
crontab -l
```

Why each piece matters:

- **`/bin/bash -lc`** — `cron` runs commands under `/bin/sh` with a minimal `PATH`. `bash -l` (login shell) sources `~/.profile` so `PATH` is sane; `-c` runs the command string.
- **`source …/.nvm/nvm.sh`** — the deploy workflow runs the portal on an nvm-installed Node (see `NODE_VERSION` in `.github/workflows/deploy-production.yml`), which may differ from the system Node. Without sourcing nvm, `pm2` (installed under nvm's Node) is not on `PATH`.
- **`pm2 resurrect`** — replays the on-disk `dump.pm2` to recreate every process PM2 was managing at the last `pm2 save`.
- **Redirect to `reboot-resurrect.log`** — keeps the cron's output for diagnosis if a future reboot doesn't recover cleanly.

---

## 4. The `dump.pm2` freshness invariant

`pm2 resurrect` is only as good as the most recent `pm2 save`. Every successful deploy writes a fresh dump — the deploy workflow runs:

```yaml
pm2 startOrReload ecosystem.config.js --update-env
pm2 save
```

So **as long as deploys keep landing, the dump stays current.** Any manual `pm2 start/stop/delete` outside a deploy must be followed by `pm2 save`, or the next reboot will resurrect a stale process list (PM2-DUMP-DRIFT, §6).

---

## 5. Verification

### 5.1 Verify the cron is installed (read-only)

```sh
ssh -i ~/.ssh/portal_deploy <ssh-user>@<your-server-ip> 'crontab -l | grep -E "@reboot.*pm2 resurrect"'
```

Expected: one matching line. No output → the cron is missing → install per §3.

The deploy workflow also checks this on every deploy and prints `WARN: pm2 @reboot cron is NOT installed.` in the deploy log when it is missing.

### 5.2 Verify the command shape (read-only, no downtime)

```sh
ssh -i ~/.ssh/portal_deploy <ssh-user>@<your-server-ip> \
  'bash -lc "source \$HOME/.nvm/nvm.sh && which pm2 && pm2 ls"'
```

Expected: `which pm2` returns a path under `~/.nvm/versions/node/`; `pm2 ls` shows the portal processes online.

### 5.3 End-to-end verification (brief downtime — schedule it)

Only run this in a maintenance window. It simulates a reboot for the PM2 daemon specifically.

```sh
ssh -i ~/.ssh/portal_deploy <ssh-user>@<your-server-ip> \
  'source $HOME/.nvm/nvm.sh && pm2 kill && sleep 2 && \
   /bin/bash -lc "source $HOME/.nvm/nvm.sh && pm2 resurrect" && \
   sleep 8 && pm2 list && \
   curl -fsS -o /dev/null -w "HTTP %{http_code}\n" http://127.0.0.1:3000/api/health'
```

Expected: `pm2 kill` exits 0; `pm2 resurrect` restores the processes; `pm2 list` shows them online; `/api/health` returns HTTP 200.

Note: `pm2 kill` stops **every** PM2 process for that user, including other apps if the user runs any.

### 5.4 Real server reboot (rare)

If a planned reboot is scheduled, check `~/.pm2/reboot-resurrect.log` afterwards for the `[PM2] Resurrecting` line. If it is absent, the cron did not fire — recover manually (`pm2 resurrect`) and investigate.

---

## 6. Footguns

### PM2-STARTUP-NOT-CONFIGURED

With no init-system entry, every reboot kills PM2 and **only** the `@reboot` cron brings it back. If the cron is removed (accidentally, or via `crontab -r`), the next reboot is a full outage of unbounded length.

**Defense:** the deploy-time warning, the §5.1 check, and this runbook.

### NO-PASSWORDLESS-SUDO

On many managed hosts the application SSH user has no `sudo` without a password. Any fix that needs root must either route around it (the §3 cron) or go through the host's support.

### PM2-DUMP-DRIFT

`pm2 resurrect` replays the on-disk `dump.pm2`. If it is stale (a `pm2 start/stop/delete` happened outside a deploy with no `pm2 save` afterwards), the post-reboot process list differs from the pre-reboot one.

**Defense:** the deploy workflow calls `pm2 save` after every `startOrReload`. Any manual PM2 change outside a deploy must end with `pm2 save`.

### CRON-RESURRECT-RACE

The `@reboot` cron fires when cron itself starts. If the web server is already accepting traffic by then, requests in the gap between boot and `pm2 resurrect` completing see 5xx responses. Expect up to about a minute of errors after a reboot.

**Mitigation:** accept the brief gap, or use a systemd-managed PM2 (§2) where you have root.

### NVM-PATH-NOT-AVAILABLE-IN-CRON

Plain `cron` does not source `~/.profile`. Without `bash -lc` + `source …/nvm.sh` in the cron command, `pm2` is not on `PATH` and the resurrect silently fails with "command not found" in the log. Any future edit to the cron line must keep that prefix.

---

## 7. What this runbook does **not** cover

- **Individual process crashes** while the daemon is alive. PM2's `autorestart`, `max_restarts` and `min_uptime` settings in `ecosystem.config.js` handle those.
- **The hosting panel suspending the application.** Contact your host.
- **Memory pressure.** `max_memory_restart` in `ecosystem.config.js` bounds each process. If the whole server runs out of memory, that is a sizing decision.
- **Switching to systemd-managed PM2.** If you gain root on the server, the `pm2 startup systemd` command in §2 supersedes the `@reboot` cron; remove the cron line once the systemd unit is in place, so PM2 isn't resurrected twice.
