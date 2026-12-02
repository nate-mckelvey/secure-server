/**
 * apps/web/lib/mcp/turn-capability.test.ts
 *
 * LOAD-BEARING: a DevJock tool call can act only for the user whose chat
 * turn minted the capability, only until it expires, and a model cannot
 * forge or retarget one.
 */

import { describe, expect, it } from 'vitest';

import {
  CHAT_TURN_CAPABILITY_TTL_MS,
  mintChatTurnCapability,
  verifyChatTurnCapability,
} from './turn-capability';

const SECRET = 'test-secret';
const NOW = 1_800_000_000_000;
const TURN = { chatSessionId: 12, userId: 42 };

describe('chat turn capability', () => {
  it('round-trips the session and its owner', () => {
    const cap = mintChatTurnCapability(TURN, { now: NOW, secret: SECRET });
    expect(verifyChatTurnCapability(cap, { now: NOW + 1000, secret: SECRET })).toEqual(TURN);
  });

  it('expires', () => {
    const cap = mintChatTurnCapability(TURN, { now: NOW, secret: SECRET });
    const later = NOW + CHAT_TURN_CAPABILITY_TTL_MS + 1;
    expect(verifyChatTurnCapability(cap, { now: later, secret: SECRET })).toBeNull();
  });

  it('rejects a capability retargeted at another session or user', () => {
    const cap = mintChatTurnCapability(TURN, { now: NOW, secret: SECRET });
    const [prefix, , user, exp, mac] = cap.split('.');
    const otherSession = [prefix, '13', user, exp, mac].join('.');
    const otherUser = [prefix, '12', '7', exp, mac].join('.');
    expect(verifyChatTurnCapability(otherSession, { now: NOW, secret: SECRET })).toBeNull();
    expect(verifyChatTurnCapability(otherUser, { now: NOW, secret: SECRET })).toBeNull();
  });

  it('rejects one signed with another secret', () => {
    const cap = mintChatTurnCapability(TURN, { now: NOW, secret: 'guess' });
    expect(verifyChatTurnCapability(cap, { now: NOW, secret: SECRET })).toBeNull();
  });

  it.each([undefined, null, 12, '', '12', 'pct1.12.42.1.x.y', 'pct0.12.42.9999999999999.x'])(
    'rejects malformed input %j without throwing',
    (bad) => {
      expect(verifyChatTurnCapability(bad, { now: NOW, secret: SECRET })).toBeNull();
    }
  );
});
