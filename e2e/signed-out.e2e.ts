/**
 * Behaviour with no session: the sign-in page, the admin gate, the old-URL
 * redirects and the uniform credentials error.
 */

import { expect, test } from '@playwright/test';

import { credentials, signInWithPassword } from './helpers';

test('sign-in page offers Google and email + password', async ({ page }) => {
  await page.goto('/auth/signin');
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
  await expect(page.getByLabel('Email')).toBeVisible();
  await expect(page.getByLabel('Password')).toBeVisible();
});

test('admin pages send a signed-out visitor to sign-in with a callbackUrl', async ({ page }) => {
  for (const path of ['/admin', '/admin/users', '/admin/company-account']) {
    await page.goto(path);
    await expect(page, path).toHaveURL(/\/auth\/signin\?.*callbackUrl=/);
  }
});

test('old admin URLs redirect to their replacements', async ({ request }) => {
  const cases: Array<[string, string]> = [
    ['/admin/orchestrator-queues', '/admin/queues'],
    ['/admin/orchestrator-dlq', '/admin/queues?tab=dead-letters'],
    ['/admin/rate-limit-state', '/admin/production-health#rate-limits'],
    ['/admin/company-account/1', '/admin/company-account'],
  ];
  for (const [from, to] of cases) {
    const res = await request.get(from, { maxRedirects: 0 });
    expect(res.status(), from).toBe(307);
    expect(res.headers()['location'], from).toBe(to);
  }
});

test('a wrong password shows the one uniform error', async ({ page }) => {
  const { email } = credentials('founder');
  await signInWithPassword(page, email, 'not-the-password');
  await expect(page).toHaveURL(/error=CredentialsSignin/);
  await expect(
    page.getByRole('alert').filter({ hasText: 'Email or password is incorrect. Try again.' })
  ).toBeVisible();
});
