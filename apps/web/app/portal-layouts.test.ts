/**
 * apps/web/app/portal-layouts.test.ts
 *
 * Every signed-in surface must render the SHARED PortalHeader.
 *
 * This reads the layout sources rather than rendering them, because the
 * failure mode being guarded is structural: a new surface shipping with a
 * forked header (or with no layout at all, which is how /account ended up
 * with no navigation) would still render fine in isolation. Only a
 * source-level assertion catches "you built a second header".
 */

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

// Package- and repo-root-relative resolution: vitest runs from the repo
// root in CI but from apps/web when invoked locally in that package.
const APP_DIR = existsSync(join(process.cwd(), 'app'))
  ? join(process.cwd(), 'app')
  : join(process.cwd(), 'apps', 'web', 'app');

/** Signed-in surfaces that must carry the shared chrome. */
const SIGNED_IN_LAYOUTS = ['admin', 'chat', 'usage', 'account'];

describe('signed-in layouts', () => {
  it.each(SIGNED_IN_LAYOUTS)('%s has a layout that renders PortalHeader', (segment) => {
    const path = join(APP_DIR, segment, 'layout.tsx');
    expect(existsSync(path), `${segment}/layout.tsx is missing — that surface has no nav`).toBe(
      true
    );
    const src = readFileSync(path, 'utf8');
    expect(src, `${segment} does not import the shared header`).toContain(
      "from '@/components/portal-header'"
    );
    expect(src, `${segment} does not render PortalHeader`).toContain('<PortalHeader');
  });

  it.each(SIGNED_IN_LAYOUTS)('%s declares which section it is', (segment) => {
    const src = readFileSync(join(APP_DIR, segment, 'layout.tsx'), 'utf8');
    expect(src, `${segment} does not pass current=`).toMatch(
      /current="(chat|usage|account|admin)"/
    );
  });

  it('no layout hardcodes its own nav links', () => {
    for (const segment of SIGNED_IN_LAYOUTS) {
      const src = readFileSync(join(APP_DIR, segment, 'layout.tsx'), 'utf8');
      // The shared header owns these destinations. A layout naming them
      // directly means a second nav has been forked.
      for (const href of ['/usage', '/account/security', '/api/auth/signout']) {
        expect(src, `${segment}/layout.tsx hardcodes ${href} — use PortalHeader`).not.toContain(
          `href="${href}"`
        );
      }
    }
  });
});
