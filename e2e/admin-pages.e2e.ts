/**
 * Every admin page renders for the founder: no HTTP error, no error boundary,
 * no uncaught browser error. The list is the /admin hub's own links plus the
 * pages the hub does not link (tabs, account, detail pages).
 */

import { expect, test } from '@playwright/test';

import { expectPageHealthy, storageStatePath } from './helpers';

test.use({ storageState: storageStatePath('founder') });

const EXTRA_PATHS = ['/admin/queues?tab=dead-letters', '/account/security', '/usage'];

test('the /admin hub and every page it links to render', async ({ page }) => {
  await expectPageHealthy(page, '/admin');
  const hrefs = await page
    .locator('main a[href^="/admin/"]')
    .evaluateAll((links) => links.map((a) => a.getAttribute('href') ?? ''));
  // A `#fragment` is a same-document jump with no HTTP response; drop it.
  const linked = hrefs.filter(Boolean).map((href) => href.split('#')[0]!);
  const paths = [...new Set([...linked, ...EXTRA_PATHS])].sort();
  expect(paths.length, 'hub links found').toBeGreaterThan(10);

  const failures: string[] = [];
  for (const path of paths) {
    await test.step(path, async () => {
      try {
        await expectPageHealthy(page, path);
      } catch (err) {
        failures.push(`${path}: ${(err as Error).message.split('\n')[0]}`);
      }
    });
  }
  expect(failures, 'pages that failed').toEqual([]);
});

test('a user detail page renders from the users list', async ({ page }) => {
  await expectPageHealthy(page, '/admin/users?period=trailing_year');
  const href = await page.locator('a[href^="/admin/users/"]').first().getAttribute('href');
  expect(href, 'a user detail link').toBeTruthy();
  await expectPageHealthy(page, href!);
});

test('the company account card shows the client record', async ({ page }) => {
  await expectPageHealthy(page, '/admin/company-account');
  await expect(page.getByText('Example Client')).toBeVisible();
});

test('the header links back to the section landing page from deeper pages', async ({ page }) => {
  for (const [path, label, landing] of [
    ['/admin/builder-keys', 'Admin', '/admin'],
    ['/account/security/2fa/enroll', 'Account', '/account/security'],
  ] as const) {
    await expectPageHealthy(page, path);
    await page.locator('header nav').getByRole('link', { name: label, exact: true }).click();
    await expect(page).toHaveURL(new URL(landing, page.url()).href);
    await expect(
      page.locator('header nav [aria-current="page"]'),
      `${label} is the current page`
    ).toHaveText(label);
  }
});
