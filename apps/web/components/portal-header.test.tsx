/**
 * apps/web/components/portal-header.test.tsx
 *
 * Navigation-consistency guardrail.
 *
 * The bug this pins: /admin used to render its own hardcoded header that
 * omitted the Usage link, and /account rendered no header at all, so the
 * nav set changed as a user moved between signed-in surfaces. Every
 * signed-in layout now renders THIS component, so asserting the link set
 * here asserts it for all of them.
 *
 * A layout that forks its own header will not be caught by this file —
 * the sibling assertion lives in portal-layouts.test.ts, which reads the
 * layout sources directly.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

let pathname = '/';
vi.mock('next/navigation', () => ({ usePathname: () => pathname }));

import { PortalHeader, type PortalSection } from './portal-header';

function hrefs(markup: string): string[] {
  return [...markup.matchAll(/href="([^"]+)"/g)].map((m) => m[1]!);
}

describe('PortalHeader', () => {
  beforeEach(() => {
    pathname = '/';
  });

  it('offers the same destinations on every section (admin-capable user)', () => {
    const sections: PortalSection[] = ['chat', 'usage', 'account', 'admin'];
    for (const current of sections) {
      const markup = renderToStaticMarkup(
        <PortalHeader canAccessAdmin canUseChat current={current} />
      );
      // Every destination is reachable from every section — either as a
      // link, or as the current-page label when you are already there.
      for (const label of ['Admin', 'Orchestrator', 'Usage', 'Account', 'Sign out']) {
        expect(markup, `${label} missing on section ${current}`).toContain(label);
      }
      expect(hrefs(markup), `sign-out missing on ${current}`).toContain('/api/auth/signout');
    }
  });

  it('renders Usage on the admin section (the link that used to vanish)', () => {
    const markup = renderToStaticMarkup(<PortalHeader canAccessAdmin canUseChat current="admin" />);
    expect(hrefs(markup)).toContain('/usage');
  });

  it('hides Admin from users without admin capability', () => {
    const markup = renderToStaticMarkup(
      <PortalHeader canAccessAdmin={false} canUseChat current="chat" />
    );
    expect(hrefs(markup)).not.toContain('/admin');
    // …but the rest of the nav is unchanged.
    expect(hrefs(markup)).toEqual(
      expect.arrayContaining(['/usage', '/account/security', '/api/auth/signout'])
    );
  });

  it('hides the Orchestrator link from roles without chat', () => {
    const markup = renderToStaticMarkup(
      <PortalHeader canAccessAdmin={false} canUseChat={false} current="usage" />
    );
    expect(markup).not.toContain('Orchestrator');
    expect(hrefs(markup)).not.toContain('/chat');
    // The brand link must not dead-end on /chat either; '/' routes by role.
    expect(hrefs(markup)[0]).toBe('/');
    expect(hrefs(markup)).toEqual(
      expect.arrayContaining(['/account/security', '/api/auth/signout'])
    );
  });

  it('does not link the page you are already on', () => {
    pathname = '/usage';
    const markup = renderToStaticMarkup(<PortalHeader canAccessAdmin canUseChat current="usage" />);
    expect(hrefs(markup)).not.toContain('/usage');
    expect(markup).toContain('aria-current="page"');
  });

  // The bug this pins: the section's item was plain text on every page of
  // the section, so /admin/builder-keys had no header link back to /admin.
  it.each([
    ['admin', 'Admin', '/admin/builder-keys', '/admin'],
    ['account', 'Account', '/account/security/2fa/enroll', '/account/security'],
  ] as const)(
    'links %s back to its landing page from deeper pages',
    (current, label, path, landing) => {
      pathname = path;
      const markup = renderToStaticMarkup(
        <PortalHeader canAccessAdmin canUseChat current={current} />
      );
      expect(markup).toMatch(new RegExp(`<a [^>]*href="${landing}"[^>]*>${label}</a>`));
      expect(markup).not.toContain('aria-current="page"');
    }
  );
});
