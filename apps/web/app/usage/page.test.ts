/**
 * apps/web/app/usage/page.test.ts
 *
 * R1 — route smoke for the customer-facing /usage receipts page (mirrors
 * the app/not-found.test.ts guard convention): asserts force-dynamic +
 * a renderable default export, and exercises one full render with the
 * auth + loader mocked (empty state and populated state).
 */

import { describe, expect, it, vi } from 'vitest';

import type { UserUsage } from '@/lib/usage/load-user-usage';

vi.mock('@/lib/auth-helpers', () => ({
  requireSignedInUser: vi.fn(async () => ({
    id: 42,
    email: 'user@example.com',
    name: 'Test User',
    role: 'client_user',
  })),
}));

const emptyTotals = { invocations: 0, costUsd: 0, inputTokens: 0, outputTokens: 0 };

// vi.mock factories are hoisted above module-level consts — the mock fn must
// be created inside vi.hoisted so the factory can close over it safely.
const { loadUserUsageMock } = vi.hoisted(() => ({
  loadUserUsageMock: vi.fn(),
}));

loadUserUsageMock.mockImplementation(
  async (): Promise<UserUsage> => ({
    rows: [],
    totalRowCount: 0,
    currentMonth: emptyTotals,
    priorMonth: emptyTotals,
    allTime: emptyTotals,
    currentMonthLabel: '2026-08',
    priorMonthLabel: '2026-07',
  })
);

vi.mock('@/lib/usage/load-user-usage', async (importOriginal) => {
  const original = (await importOriginal()) as Record<string, unknown>;
  return { ...original, loadUserUsage: loadUserUsageMock };
});

import * as usagePageModule from './page';

describe('app/usage/page.tsx — route smoke', () => {
  it('exports dynamic = "force-dynamic"', () => {
    expect((usagePageModule as { dynamic?: unknown }).dynamic).toBe('force-dynamic');
  });

  it('exports a default async component that renders the empty state', async () => {
    const element = await usagePageModule.default();
    expect(element).toBeTruthy();
    const html = JSON.stringify(element);
    expect(html).toContain('No AI usage yet');
    expect(html).toContain('Export CSV');
  });

  it('renders populated rows with honest source labels and 8-decimal cost', async () => {
    loadUserUsageMock.mockResolvedValueOnce({
      rows: [
        {
          id: 1,
          agentId: 'client-orchestrator',
          agentName: 'Client Orchestrator',
          model: 'claude-haiku-4-5-20251001',
          inputTokens: 12733,
          outputTokens: 14,
          costUsd: '0.00168859',
          usageSource: 'devjock_billing',
          chatSessionId: 9,
          chatSessionName: 'My chat',
          startedAt: new Date('2026-08-13T17:48:00Z'),
          completedAt: new Date('2026-08-13T17:48:05Z'),
          errored: false,
        },
        {
          id: 2,
          agentId: 'client-orchestrator',
          agentName: 'Client Orchestrator',
          model: 'claude-haiku-4-5-20251001',
          inputTokens: 100,
          outputTokens: 5,
          costUsd: '0.00010000',
          usageSource: null,
          chatSessionId: 9,
          chatSessionName: 'My chat',
          startedAt: new Date('2026-08-12T10:00:00Z'),
          completedAt: null,
          errored: true,
        },
      ],
      totalRowCount: 2,
      currentMonth: { invocations: 2, costUsd: 0.00178859, inputTokens: 12833, outputTokens: 19 },
      priorMonth: emptyTotals,
      allTime: { invocations: 2, costUsd: 0.00178859, inputTokens: 12833, outputTokens: 19 },
      currentMonthLabel: '2026-08',
      priorMonthLabel: '2026-07',
    });

    const element = await usagePageModule.default();
    const html = JSON.stringify(element);
    expect(html).toContain('$0.00168859');
    expect(html).toContain('Metered');
    expect(html).toContain('Estimated (legacy)');
    expect(html).toContain('/chat/9');
  });
});
