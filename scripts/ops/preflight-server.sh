#!/usr/bin/env bash
# scripts/ops/preflight-server.sh
#
# Pre-first-deploy server checks — the executable form of the first-deploy
# gotchas learned on real deploys. Run BEFORE the first deploy; every FAIL has a fix
# printed next to it.
#
# Usage:
#   scripts/ops/preflight-server.sh <ssh-user>@<host> [ssh-key-file] [app-path]
# Example:
#   scripts/ops/preflight-server.sh master_abc@203.0.113.10 ~/.ssh/client_gha_deploy \
#     /home/master/applications/xyz/public_html
set -uo pipefail

if [ $# -lt 1 ]; then
  echo "usage: $0 <user@host> [ssh-key-file] [app-public-html-path]" >&2
  exit 2
fi
TARGET="$1"
KEY_OPT=""
[ $# -ge 2 ] && KEY_OPT="-i $2"
APP_PATH="${3:-}"

pass=0; fail=0; warn=0
ok()   { echo "  PASS  $1"; pass=$((pass+1)); }
bad()  { echo "  FAIL  $1"; echo "        fix: $2"; fail=$((fail+1)); }
meh()  { echo "  WARN  $1"; echo "        note: $2"; warn=$((warn+1)); }

rssh() { ssh $KEY_OPT -o BatchMode=yes -o ConnectTimeout=10 "$TARGET" "$1" 2>/dev/null; }

echo "== preflight: $TARGET =="

# 0. SSH reachability (keyed, non-interactive)
if rssh 'true'; then ok "keyed SSH login works"; else
  bad "keyed SSH login failed" "install the pubkey via Cloudways panel > Master Credentials > SSH Public Keys; pass the matching key file as arg 2"
  echo "== aborting: no SSH =="; exit 1
fi

# 1. mod_proxy_http — NOT enabled by default on a fresh Cloudways server;
#    without it the .htaccess [P] proxy 500s (AH01144).
MODS=$(rssh 'apache2ctl -M 2>/dev/null || apachectl -M 2>/dev/null')
if [ -n "$MODS" ]; then
  if echo "$MODS" | grep -q 'proxy_http_module'; then
    ok "Apache mod_proxy_http enabled"
  else
    bad "Apache mod_proxy_http NOT enabled" "one Cloudways live-chat request: 'please a2enmod proxy_http on server <ip>' (~20 min). Do this right after creating the app."
  fi
else
  meh "cannot list Apache modules as this user" "verify via Cloudways support: 'is proxy_http enabled on server <ip>?' — the .htaccess [P] rule 500s (AH01144) without it"
fi

# 2. nvm + Node 20.x (system Node on Cloudways is too old for the chassis)
NODEV=$(rssh 'export NVM_DIR=$HOME/.nvm; . $NVM_DIR/nvm.sh >/dev/null 2>&1; node --version')
case "$NODEV" in
  v20.*) ok "nvm Node $NODEV" ;;
  v*)    meh "Node is $NODEV (expected v20.x)" "nvm install 20.18.0 && nvm alias default 20.18.0" ;;
  *)     bad "nvm/Node not found for this user" "install nvm, then: nvm install 20.18.0 && nvm alias default 20.18.0" ;;
esac

# 3. corepack/pnpm
PNPMV=$(rssh 'export NVM_DIR=$HOME/.nvm; . $NVM_DIR/nvm.sh >/dev/null 2>&1; pnpm --version')
if [ -n "$PNPMV" ]; then ok "pnpm $PNPMV"; else
  bad "pnpm not available" "corepack enable && corepack prepare pnpm@9.12.0 --activate (after nvm Node is active)"
fi

# 4. pm2 + reboot resurrection
PM2V=$(rssh 'export NVM_DIR=$HOME/.nvm; . $NVM_DIR/nvm.sh >/dev/null 2>&1; pm2 --version')
if [ -n "$PM2V" ]; then ok "pm2 $PM2V"; else
  bad "pm2 not installed" "npm install -g pm2 (under the nvm Node), then add the @reboot resurrect cron — see docs/runbooks/pm2-startup-on-reboot.md"
fi
CRON=$(rssh 'crontab -l 2>/dev/null | grep -c "@reboot.*pm2"')
if [ "${CRON:-0}" -ge 1 ]; then ok "@reboot pm2 resurrect cron present"; else
  meh "no @reboot pm2 cron found" "crontab -e: @reboot <nvm-node-path>/pm2 resurrect (docs/runbooks/pm2-startup-on-reboot.md)"
fi

# 5. app path + private_html env (when app path given)
if [ -n "$APP_PATH" ]; then
  if rssh "test -d '$APP_PATH'"; then ok "app path exists: $APP_PATH"; else
    bad "app path missing: $APP_PATH" "create the Cloudways Custom App (Hybrid stack) first; the path is /home/master/applications/<slug>/public_html"
  fi
  ENVP="$APP_PATH/../private_html/.env.production"
  if rssh "test -f '$ENVP'"; then ok ".env.production present (private_html)"; else
    meh ".env.production not found at $ENVP" "generate: node scripts/ops/gen-env-production.mjs --out <outside-repo>; fill; upload; delete local copy"
  fi
fi

echo "== preflight: $pass pass, $warn warn, $fail fail =="
[ $fail -eq 0 ]
