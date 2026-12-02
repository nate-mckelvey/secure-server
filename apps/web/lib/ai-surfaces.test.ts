/**
 * apps/web/lib/ai-surfaces.test.ts
 *
 * LOAD-BEARING: the AI-only admin surfaces disappear while AI is off; every
 * other surface is unaffected.
 */

import { describe, expect, it, vi } from 'vitest';

const ai = vi.hoisted(() => ({ enabled: false }));

vi.mock('server-only', () => ({}));
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
}));
vi.mock('@client/shared', () => ({ isAiEnabled: () => ai.enabled }));

import { AI_ADMIN_SURFACES, isAdminSurfaceLive, notFoundWhileAiOff } from './ai-surfaces';

describe('AI admin surfaces', () => {
  it('are hidden and 404 while AI is off', () => {
    ai.enabled = false;
    for (const href of AI_ADMIN_SURFACES) expect(isAdminSurfaceLive(href)).toBe(false);
    expect(() => notFoundWhileAiOff()).toThrow('NEXT_NOT_FOUND');
  });

  it('come back when AI is on', () => {
    ai.enabled = true;
    for (const href of AI_ADMIN_SURFACES) expect(isAdminSurfaceLive(href)).toBe(true);
    expect(() => notFoundWhileAiOff()).not.toThrow();
  });

  it('never affect the other admin surfaces', () => {
    ai.enabled = false;
    for (const href of ['/admin/users', '/admin/scheduler-crons', '/admin/invoice-check']) {
      expect(isAdminSurfaceLive(href)).toBe(true);
    }
  });
});
