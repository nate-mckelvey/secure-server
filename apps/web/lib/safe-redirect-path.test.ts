/**
 * apps/web/lib/safe-redirect-path.test.ts
 *
 * LOAD-BEARING: the post-2FA and trusted-device redirects must never leave
 * the portal's origin.
 */

import { describe, expect, it } from 'vitest';

import { safeRedirectPath } from './safe-redirect-path';

describe('safeRedirectPath', () => {
  it.each([
    ['/', '/'],
    ['/admin/users', '/admin/users'],
    ['/workflows/invoice-check?run=12', '/workflows/invoice-check?run=12'],
  ])('keeps the same-origin path %s', (input, expected) => {
    expect(safeRedirectPath(input)).toBe(expected);
  });

  it.each([
    'https://evil.example/phish',
    '//evil.example/phish',
    '/\\evil.example/phish',
    '/\t/evil.example',
    'javascript:alert(1)',
    'admin/users',
    '',
    undefined,
    null,
    42,
  ])('falls back for %j', (input) => {
    expect(safeRedirectPath(input)).toBe('/');
  });

  it('uses the supplied fallback', () => {
    expect(safeRedirectPath('//evil.example', '/admin')).toBe('/admin');
  });
});
