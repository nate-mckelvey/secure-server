/**
 * apps/web/lib/admin/load-live-workflow-stages.ts
 *
 * Signed-off live stage per workflow package (workflow_releases), for the
 * access gates. Its own module so auth-helpers tests can mock it. Fails
 * CLOSED: on a DB error it returns no live stages, so members simply do not
 * see packaged workflows until the read succeeds again.
 */

import { loadLiveWorkflowStages } from '@client/db';
import { logger } from '@client/shared';

export async function loadLiveWorkflowStagesSafe(): Promise<Record<string, string>> {
  try {
    return await loadLiveWorkflowStages();
  } catch (err) {
    logger.warn('access.live_workflow_stages_unreadable', {
      error: err instanceof Error ? err.message : String(err),
    });
    return {};
  }
}
