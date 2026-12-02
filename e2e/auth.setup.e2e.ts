/**
 * Signs each seeded role in through the real email + password form once and
 * saves the session for the other specs.
 */

import { expect, test as setup } from '@playwright/test';

import { ROLES, credentials, signInWithPassword, storageStatePath } from './helpers';

for (const role of ROLES) {
  setup(`sign in as ${role}`, async ({ page }) => {
    const { email, password } = credentials(role);
    await signInWithPassword(page, email, password);
    await expect(page).not.toHaveURL(/\/auth\/signin/);
    await page.context().storageState({ path: storageStatePath(role) });
  });
}
