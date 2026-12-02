/**
 * apps/web/lib/ai-surfaces.ts
 *
 * Admin surfaces that only mean something while AI is on (chat transcripts,
 * the agent-run ledger). While AI_PROVIDER=none they are hidden from the
 * /admin index and every route under them is a 404, like any page the
 * viewer may not see. The code, tables and history stay, so switching AI on
 * brings them back with a deploy.
 */

import 'server-only';

import { notFound } from 'next/navigation';

import { isAiEnabled } from '@client/shared';

export const AI_ADMIN_SURFACES: ReadonlySet<string> = new Set([
  '/admin/chat-sessions',
  '/admin/agent-invocations',
]);

/** Should this /admin surface be offered right now? */
export function isAdminSurfaceLive(href: string): boolean {
  return isAiEnabled() || !AI_ADMIN_SURFACES.has(href);
}

/** Call after the route's own access gate. */
export function notFoundWhileAiOff(): void {
  if (!isAiEnabled()) notFound();
}
