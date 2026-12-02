/**
 * The role matrix from apps/web/lib/access-model.ts, checked through real
 * sessions: wide roles reach the hub and the data streams; members with no
 * department see nothing; founder-only pages stay founder-only.
 */

import { test } from '@playwright/test';

import { expectNotFound, expectPageHealthy, storageStatePath, type Role } from './helpers';

const FOUNDER_ONLY = ['/admin/users', '/admin/security-events'];
const DATA_STREAMS = ['/admin/connections', '/admin/queues', '/admin/production-health'];

for (const role of ['admin', 'builder'] as const satisfies readonly Role[]) {
  test.describe(`${role}`, () => {
    test.use({ storageState: storageStatePath(role) });

    test('reaches the hub and the data streams', async ({ page }) => {
      for (const path of ['/admin', ...DATA_STREAMS]) await expectPageHealthy(page, path);
    });

    test('gets 404 on founder-only pages', async ({ page }) => {
      for (const path of FOUNDER_ONLY) await expectNotFound(page, path);
    });
  });
}

for (const role of ['operator', 'client_user'] as const satisfies readonly Role[]) {
  test.describe(`${role} with no department`, () => {
    test.use({ storageState: storageStatePath(role) });

    test('gets 404 on the hub, data streams, workflows and founder pages', async ({ page }) => {
      for (const path of ['/admin', ...DATA_STREAMS, '/admin/invoice-check', ...FOUNDER_ONLY]) {
        await expectNotFound(page, path);
      }
    });
  });
}
