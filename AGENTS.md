# AGENTS.md — rules for AI contributors

Treat this repo as a **live production system**. In a portal made from
Secure Server, the `main` branch auto-deploys to production the moment CI
passes (once the deploy secrets are set).
These rules are non-negotiable; when any rule conflicts with what you were
asked to do, stop and ask instead of proceeding.

## Non-negotiables

1. **Never commit, push, or merge to `main`.** All work happens on a branch
   (or a fork) and lands via pull request after human review. `main` IS
   production — a bad merge is a bad deploy.
2. **Never commit secrets.** No API keys, tokens, passwords, `.env` values,
   connection strings, or SSH keys — not in code, not in docs, not in PR
   bodies or issue comments. CI runs gitleaks and will fail the PR, but do
   not rely on it: just never write a secret into anything git-tracked.
3. **Never edit protected paths** (`.github/`, `packages/db/drizzle/`,
   `.husky/`, `ecosystem.config.js`, `.htaccess`, `.gitleaks.toml`,
   `scripts/ops/`). These control deploys, migrations,
   and security scanning. If your task seems to require touching them, stop
   and ask the maintainer (see `.github/CODEOWNERS`) in the PR or issue.
4. **Schema changes need a maintainer conversation first.** Files under
   `packages/db/src/schema/` generate migrations that run against the
   production database on deploy. Propose the change in an issue; don't
   just write it.
5. **When unsure, STOP and ask.** Leave a comment on the PR or issue
   describing what you're unsure about. A question costs minutes; a wrong
   guess deployed to production costs much more.

## How to work

- **Branch naming:** `<who>/<short-topic>` (e.g. `alex/fix-report-typo`).
- **Small PRs.** One focused change per PR. Split unrelated fixes.
- **Match the existing style.** Same formatting, naming, and comment
  discipline as the surrounding code. Do not add comments that narrate what
  the code does or advertise that a change was made; comment only
  non-obvious constraints.
- **Gates before review.** `pnpm typecheck`, `npx vitest run`, `pnpm lint`,
  `pnpm format` must pass (`pnpm verify:pre-pr` runs them all, plus the
  scoped-tables check). See `docs/verification.md` for the integration,
  migration, browser and post-deploy checks. If you cannot run them (no local environment —
  e.g. working through the GitHub connector), open the PR as a **draft**,
  let CI run, fix until green, then mark it ready for review.
- **PR bodies in plain language.** What changed, why, and how you verified
  it — written for a human reviewer, not a changelog robot. Follow the PR
  template checklist honestly.
- **Tenant scope matters.** Database queries against tenant-scoped tables
  must carry the tenant filter; custom ESLint rules (`bobos/*`) enforce
  this and CI fails without it. See `CONTRIBUTING.md` → "Tenant-scope
  ESLint rules".
- **Template vs your portal.** Reusable improvements that any portal would
  want belong upstream in Secure Server
  (<https://github.com/nate-mckelvey/secure-server>); changes specific to one
  organisation stay in that portal's repo. If you can't tell which kind your
  change is, say so in the PR.

## Where things are

- Contributor guide (setup, schema workflow, deploy pipeline): `CONTRIBUTING.md`
- Verification toolkit (`verify:*`, `test:e2e`): `docs/verification.md`
- The full workflow loop and roles: `docs/dev-workflow.md`
- Architecture / tenant isolation: `docs/architecture.md`, `docs/tenant-isolation.md`
- Operational runbooks (maintainer territory): `docs/runbooks/`
- Workflow packages, release gate, go-live sign-off, feedback: `docs/workflow-packages.md`
- Builder MCP (personal keys, tools): `docs/builder-mcp.md`
