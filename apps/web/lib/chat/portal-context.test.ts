/**
 * apps/web/lib/chat/portal-context.test.ts
 *
 * R5 — pins the [portal-context] header format (the manifest tool
 * descriptions depend on it) and that each turn carries a capability for
 * exactly that turn's session and user.
 */

import { describe, expect, it } from 'vitest';

import { verifyChatTurnCapability } from '@/lib/mcp/turn-capability';

import { buildPortalContextHeader, wrapMessageWithPortalContext } from './portal-context';

describe('portal-context header', () => {
  it('pins the exact header format', () => {
    expect(buildPortalContextHeader('pct1.abc')).toBe('[portal-context] chat_capability=pct1.abc');
  });

  it('prepends a capability for this turn, then a blank line, then the user message', () => {
    const wrapped = wrapMessageWithPortalContext(
      { chatSessionId: 7, userId: 42 },
      'What has AI cost this month?'
    );
    const match =
      /^\[portal-context\] chat_capability=(\S+)\n\nWhat has AI cost this month\?$/.exec(wrapped);
    expect(match).not.toBeNull();
    expect(verifyChatTurnCapability(match![1])).toEqual({ chatSessionId: 7, userId: 42 });
  });
});
