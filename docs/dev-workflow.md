# Development workflow

> **The one rule: `main` is production.** Every push to `main` that passes CI
> auto-deploys to the live portal (once the deploy secrets are set). Nothing
> reaches `main` except a reviewed, squash-merged pull request. This is
> enforced socially (only the maintainer merges, and contributors' AI tooling
> is instructed to never touch `main`) and by a `.husky/pre-push` guard for
> local clones. Write access grants the technical ability to push `main` — the
> rule stands anyway.

## Roles

| Role            | Who                                  | Can do                                                                   |
| --------------- | ------------------------------------ | ------------------------------------------------------------------------ |
| **Maintainer**  | The owner of your install's repo     | Review + merge PRs, edit protected paths, run server ops, rotate secrets |
| **Contributor** | Everyone else — human or AI-assisted | Branch (`<who>/<topic>`) → PR                                            |

AI agents (Claude Desktop, Claude Code, etc.) contributing here follow
[`AGENTS.md`](../AGENTS.md) — the same rules in agent-directed form.

## The loop

1. **Sync** — start from the latest `main` (`git pull`, or sync your fork).
2. **Branch** — `<who>/<short-topic>`, e.g. `alex/invoice-report-fix`,
   `claude/resend-email-provider`. Never work on `main`.
3. **Edit** — match the existing code style and comment discipline.
4. **Gates** — before asking for review, all four must be green:

   ```bash
   pnpm typecheck
   npx vitest run
   pnpm lint
   pnpm format
   ```

   `pnpm verify:pre-pr` runs them all, plus the scoped-tables check — see
   [verification.md](verification.md).

   **No local environment?** (e.g. contributing through a GitHub connector):
   open the PR as a **draft** early and let CI be the gate — push, read the CI
   results on the PR, fix, repeat until green, then mark ready.

5. **PR** — plain-language body (the template guides you). Small, focused PRs
   merge fast; grab-bag PRs stall.
6. **Review** — the maintainer reviews every PR. Address comments by pushing
   new commits to the same branch (never force-push a branch under review).
7. **Squash merge** — the maintainer merges via GitHub ("Squash and merge").
   History on `main` stays linear, one commit per PR.
8. **Auto-deploy** — CI runs on `main`; when green, `Deploy Production` fires
   (build → rsync → migrate → seed → `pm2 reload` → `/api/health` smoke).
   Watch the Actions tab until the deploy is green. Rollback procedure:
   [`CONTRIBUTING.md`](../CONTRIBUTING.md#rollback).

## Protected paths — maintainer only

Changes here are high-blast-radius (deploys, migrations, security scanning,
server process config). Don't edit them in a contributor PR — open an issue or
ask in your PR instead. They are listed in [`.github/CODEOWNERS`](../.github/CODEOWNERS):

- `.github/` — CI + deploy workflows, templates, CODEOWNERS
- `packages/db/drizzle/` — migrations (auto-run against production on deploy)
- `.husky/` — git hooks
- `ecosystem.config.js` — PM2 process config
- `.htaccess` — Apache reverse-proxy config
- `.gitleaks.toml` — secret-scanning rules
- `scripts/ops/` — server ops scripts

Schema changes (`packages/db/src/schema/`) generate migrations, so treat them
the same way: propose in an issue first.

## Secrets

Never in git, never in a PR body or comment, never in an issue. `gitleaks`
scans every commit locally (pre-commit hook) and every push/PR in CI. A secret
that leaks into a diff must be **rotated**, not just removed — see
[`docs/runbooks/secret-rotation.md`](runbooks/secret-rotation.md). Generated
secrets go into your password manager and onto the server; delete any local
copy.

## Windows + Claude Code notes

- **Encoding:** write files as UTF-8 **without BOM**. Never use PowerShell
  `Get-Content`/`Set-Content` for bulk edits (they mangle encodings); use Node
  `fs` or .NET `UTF8Encoding($false)` writes. Commit messages with em-dashes:
  `git commit -F <file>`.
- **Worktrees:** Claude Code worktrees under `.claude/worktrees/<name>/` need
  their own `pnpm install`, and the long path can break vitest ESM resolution
  (MAX_PATH). Install with a short virtual store, for example
  `pnpm install --prefer-offline --virtual-store-dir="D:\pvs"`.
