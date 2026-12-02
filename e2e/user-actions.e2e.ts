/**
 * The confirm modals on /admin/users/[userId], driven through the real
 * Server Actions against the throwaway database. Each modal's submit stays
 * disabled until its inputs are valid; the reversible actions are submitted
 * and their result checked. Acts only on the password-less subject user.
 *
 * Not submitted here: GDPR erasure (enqueues a cascade on a queue this
 * environment has no Redis for) and force-disable 2FA (needs an enrolled
 * user); their rendering is pinned by confirm-modals.test.tsx.
 */

import { expect, test, type Page } from '@playwright/test';

import { storageStatePath, subjectUser } from './helpers';

test.use({ storageState: storageStatePath('founder') });
test.describe.configure({ mode: 'serial' });

function modal(page: Page, trigger: string) {
  return page.locator('details', {
    has: page.locator('summary', { hasText: new RegExp(`^${trigger}$`) }),
  });
}

async function open(page: Page, trigger: string) {
  const m = modal(page, trigger);
  await m.locator('summary').click();
  await expect(m.locator('h2')).toBeVisible();
  return m;
}

async function fillSourceAndReference(m: ReturnType<typeof modal>, source: string) {
  await m.locator('#requestSource').selectOption(source);
  await m.locator('#requestReference').fill('e2e characterization run');
}

test('set password: needs matching passwords and the typed email, then stages it', async ({
  page,
}) => {
  const subject = subjectUser();
  await page.goto(`/admin/users/${subject.id}`);
  const m = await open(page, 'Set / change password');
  const submit = m.getByRole('button', { name: 'Set password' });
  await expect(submit).toBeDisabled();

  await m.locator('#password').fill('e2e-subject-pass');
  await m.locator('#passwordConfirm').fill('e2e-subject-pasz');
  await expect(m.getByText('passwords do not match')).toBeVisible();
  await m.locator('#passwordConfirm').fill('e2e-subject-pass');
  await m.locator('#typeConfirm').fill(subject.email.toUpperCase());
  await expect(m.getByText('type-to-confirm does not match the subject email')).toBeVisible();
  await expect(submit).toBeDisabled();

  await m.locator('#typeConfirm').fill(subject.email);
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(m.getByText('credentialCreated: true')).toBeVisible();
  await expect(m.getByRole('link', { name: 'Close' })).toHaveAttribute(
    'href',
    `/admin/users/${subject.id}`
  );
});

test('force re-authentication: needs a source and a reference, then revokes', async ({ page }) => {
  const subject = subjectUser();
  await page.goto(`/admin/users/${subject.id}`);
  const m = await open(page, 'Force re-authentication');
  const submit = m.getByRole('button', { name: 'Force re-authentication' });
  await expect(submit).toBeDisabled();

  await m.locator('#requestSource').selectOption('ops_request');
  await m.locator('#requestReference').fill('abc');
  await expect(submit).toBeDisabled();
  await m.locator('#requestReference').fill('abcd');
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(m.getByText('previousBumpedAt: never')).toBeVisible();
  await expect(m.getByText('requestSource: ops_request')).toBeVisible();
});

test('soft delete → GDPR form → restore', async ({ page }) => {
  const subject = subjectUser();
  await page.goto(`/admin/users/${subject.id}`);

  const del = await open(page, 'Soft-delete user');
  const delSubmit = del.getByRole('button', { name: 'Record soft-delete' });
  await expect(delSubmit).toBeDisabled();
  await fillSourceAndReference(del, 'user_request');
  await delSubmit.click();
  // The action refreshes the page, which swaps this modal for the restore
  // one in place; the result shows there.
  await expect(page.getByText(/SOFT-DELETED \(recorded basis: user_request\)/)).toBeVisible();

  await page.goto(`/admin/users/${subject.id}`);
  const gdpr = await open(page, 'GDPR full erasure \\(cascade\\)');
  const gdprSubmit = gdpr.getByRole('button', { name: 'GDPR full erasure (with cascade)' });
  await expect(gdprSubmit).toBeDisabled();
  await fillSourceAndReference(gdpr, 'gdpr_erasure');
  await expect(gdprSubmit).toBeEnabled();

  await page.goto(`/admin/users/${subject.id}`);

  const restore = await open(page, 'Un-soft-delete user');
  const restoreSubmit = restore.getByRole('button', { name: 'Record restore' });
  await expect(restoreSubmit).toBeDisabled();
  await fillSourceAndReference(restore, 'user_request');
  await restoreSubmit.click();
  await expect(page.locator('.bg-green-50')).toBeVisible();

  await page.goto(`/admin/users/${subject.id}`);
  await expect(modal(page, 'Soft-delete user')).toHaveCount(1);
});
