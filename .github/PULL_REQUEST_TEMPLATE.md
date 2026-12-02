## What & why

<!-- Plain language, for a human reviewer: what does this change, and why?
     If it fixes an issue, link it: Fixes #123 -->

## How was it verified?

<!-- Gates run locally? CI on this PR? Clicked through the UI? Say what you
     actually did. -->

## Checklist

- [ ] This is a branch/fork PR — nothing was pushed to `main` (`main` deploys to production)
- [ ] Gates are green — `pnpm typecheck` · `npx vitest run` · `pnpm lint` · `pnpm format` — **or** this is a draft PR using CI as the gate
- [ ] No secrets, `.env` values, tokens, or credentials anywhere in this diff, PR body, or comments
- [ ] No protected paths touched (`.github/`, `packages/db/drizzle/`, `.husky/`, `ecosystem.config.js`, `.htaccess`, `.gitleaks.toml`, `scripts/ops/`) — or the maintainer is explicitly looped in
- [ ] Upstream check: if this change would benefit every Secure Server install, consider sending it to the upstream `secure-server` repo too
- [ ] UI change: screenshot attached
