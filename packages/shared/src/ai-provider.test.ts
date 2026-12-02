/**
 * packages/shared/src/ai-provider.test.ts
 *
 * The portal-wide AI switch. LOAD-BEARING pins:
 *   - unset / unknown AI_PROVIDER means NO AI (opt-in only)
 *   - with the switch off, DevJock is disabled EVEN WITH a bearer token
 *     present (the choke point in isDevjockEnabled), and the 'none' provider
 *     refuses every chat with AiDisabledError
 *   - AI_PROVIDER=devjock + credentials + workspace enables the DevJock
 *     provider
 */

import { afterEach, describe, expect, it } from 'vitest';

import {
  AiDisabledError,
  devjockAgentProvider,
  getAgentProvider,
  isAiEnabled,
  resolveAiProvider,
} from './ai-provider';
import { isDevjockEnabled } from './devjock';

const SAVED = { ...process.env };

afterEach(() => {
  for (const k of ['AI_PROVIDER', 'DEVJOCK_BEARER_TOKEN', 'DEVJOCK_DISABLED']) {
    if (SAVED[k] === undefined) delete process.env[k];
    else process.env[k] = SAVED[k];
  }
});

describe('resolveAiProvider', () => {
  it.each([
    [undefined, 'none'],
    ['', 'none'],
    ['none', 'none'],
    ['openai', 'none'],
    ['devjock', 'devjock'],
    [' DevJock ', 'devjock'],
  ])('AI_PROVIDER=%j → %s', (value, expected) => {
    expect(resolveAiProvider({ AI_PROVIDER: value })).toBe(expected);
  });
});

describe('the switch is the choke point', () => {
  it('a DevJock bearer alone does NOT enable DevJock', () => {
    delete process.env.AI_PROVIDER;
    process.env.DEVJOCK_BEARER_TOKEN = 'shared-bearer';
    expect(isDevjockEnabled()).toBe(false);
    expect(isAiEnabled()).toBe(false);
  });

  it("the 'none' provider refuses to chat", async () => {
    const provider = getAgentProvider({ AI_PROVIDER: 'none' });
    expect(provider.name).toBe('none');
    expect(provider.isConfigured()).toBe(false);
    expect(await provider.listAgents()).toBeNull();
    await expect(provider.chat({ agentId: 1, message: 'hi' })).rejects.toBeInstanceOf(
      AiDisabledError
    );
  });

  it('AI_PROVIDER=devjock with a bearer enables DevJock', () => {
    process.env.AI_PROVIDER = 'devjock';
    process.env.DEVJOCK_BEARER_TOKEN = 'client-bearer';
    expect(isDevjockEnabled()).toBe(true);
    expect(getAgentProvider().name).toBe('devjock');
  });

  it('AI_PROVIDER=devjock without credentials stays disabled', async () => {
    process.env.AI_PROVIDER = 'devjock';
    delete process.env.DEVJOCK_BEARER_TOKEN;
    expect(isDevjockEnabled()).toBe(false);
    expect(devjockAgentProvider.isConfigured()).toBe(false);
    await expect(devjockAgentProvider.chat({ agentId: 1, message: 'hi' })).rejects.toBeInstanceOf(
      AiDisabledError
    );
  });

  it('DEVJOCK_DISABLED=1 still wins', () => {
    process.env.AI_PROVIDER = 'devjock';
    process.env.DEVJOCK_BEARER_TOKEN = 'client-bearer';
    process.env.DEVJOCK_DISABLED = '1';
    expect(isDevjockEnabled()).toBe(false);
  });
});
