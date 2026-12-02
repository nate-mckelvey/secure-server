#!/usr/bin/env bash
# scripts/ops/set-deploy-secrets.sh
#
# Set the deploy pipeline's GitHub repo secrets STDIN-ONLY. First-deploy
# gotcha:
# `gh secret set NAME --body "$v"` from Git Bash MSYS-mangles POSIX-style
# values — CLOUDWAYS_APP_PATH (/home/master/...) got silently rewritten to a
# Windows path and the deploy failed with a masked-path rsync ENOENT. Piping
# via stdin avoids MSYS path conversion entirely.
#
# Usage (run from the client repo root; gh must be authed to the client repo):
#   scripts/ops/set-deploy-secrets.sh <host-ip> <ssh-user> <app-path> <ssh-key-file>
# Example:
#   scripts/ops/set-deploy-secrets.sh 203.0.113.10 master_abc \
#     /home/master/applications/xyz/public_html ~/.ssh/client_gha_deploy
set -euo pipefail

if [ $# -ne 4 ]; then
  echo "usage: $0 <cloudways-host-ip> <ssh-master-user> <app-public-html-path> <ssh-private-key-file>" >&2
  exit 2
fi

HOST="$1"; USER="$2"; APP_PATH="$3"; KEY_FILE="$4"

if [ ! -f "$KEY_FILE" ]; then
  echo "set-deploy-secrets: key file not found: $KEY_FILE" >&2
  exit 2
fi
case "$APP_PATH" in
  /home/*) ;;
  *) echo "set-deploy-secrets: app path should be absolute like /home/master/applications/<slug>/public_html (got: $APP_PATH)" >&2; exit 2 ;;
esac

repo=$(gh repo view --json nameWithOwner -q .nameWithOwner)
echo "Setting deploy secrets on $repo (stdin-piped)..."

printf '%s' "$HOST"     | gh secret set CLOUDWAYS_HOST
printf '%s' "$USER"     | gh secret set CLOUDWAYS_USER
printf '%s' "$APP_PATH" | gh secret set CLOUDWAYS_APP_PATH
gh secret set CLOUDWAYS_SSH_KEY < "$KEY_FILE"

echo "Done. Verify:"
gh secret list
echo
echo "Note: setting CLOUDWAYS_HOST arms the deploy workflow's secret-presence"
echo "gate — the next CI-green push to main will really deploy."
