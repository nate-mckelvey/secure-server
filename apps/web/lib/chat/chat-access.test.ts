/**
 * apps/web/lib/chat/chat-access.test.ts
 *
 * LOAD-BEARING pins for the chat switches:
 *   - while AI is off, chat is off for every role, whatever the config says
 *   - a configured list is honoured exactly
 *   - an explicit empty list turns chat off for everyone
 *   - every malformed / missing shape falls back to founders ONLY — a config
 *     mistake can narrow access, never widen it
 *   - the repo's own client.config.json parses cleanly
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';
import type * as SharedModule from '@client/shared';

const ai = vi.hoisted(() => ({ enabled: false }));

vi.mock('server-only', () => ({}));
vi.mock('@client/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof SharedModule>()),
  isAiEnabled: () => ai.enabled,
}));

import { __resetClientConfigCacheForTests } from '@client/shared';

import { isChatEnabledForRole, loadChatAccessConfig, parseChatAccessConfig } from './chat-access';

describe('parseChatAccessConfig', () => {
  it('honours a configured role list', () => {
    const c = parseChatAccessConfig({ chat: { enabledForRoles: ['founder', 'operator'] } });
    expect([...c.enabledForRoles].sort()).toEqual(['founder', 'operator']);
    expect(c.errors).toEqual([]);
  });

  it('an explicit empty list turns chat off for everyone', () => {
    const c = parseChatAccessConfig({ chat: { enabledForRoles: [] } });
    expect(c.enabledForRoles.size).toBe(0);
    expect(c.errors).toEqual([]);
  });

  it.each([
    ['no chat block', {}],
    ['null config', null],
    ['chat is not an object', { chat: 'everyone' }],
    ['roles is not an array', { chat: { enabledForRoles: 'operator' } }],
    ['roles holds a non-string', { chat: { enabledForRoles: ['operator', 1] } }],
  ])('%s → founders only, with an error recorded', (_label, raw) => {
    const c = parseChatAccessConfig(raw);
    expect([...c.enabledForRoles]).toEqual(['founder']);
    expect(c.errors.length).toBe(1);
  });
});

describe('loadChatAccessConfig', () => {
  it("parses the repo's client.config.json without falling back", () => {
    const root = existsSync(join(process.cwd(), 'client.config.json'))
      ? process.cwd()
      : join(process.cwd(), '..', '..');
    const c = loadChatAccessConfig({ configPath: join(root, 'client.config.json') });
    expect(c.errors).toEqual([]);
    expect([...c.enabledForRoles]).toEqual(['founder']);
  });

  it('an unreadable path falls back to founders only', () => {
    const c = loadChatAccessConfig({ configPath: join(process.cwd(), 'does-not-exist.json') });
    expect([...c.enabledForRoles]).toEqual(['founder']);
    expect(c.errors.length).toBe(1);
  });
});

describe('isChatEnabledForRole', () => {
  it('LOAD-BEARING: is false for every role while AI is off', () => {
    ai.enabled = false;
    __resetClientConfigCacheForTests();
    for (const role of ['founder', 'admin', 'builder', 'operator']) {
      expect(isChatEnabledForRole(role)).toBe(false);
    }
  });

  it('with AI on, follows the repo config (founders only today)', () => {
    ai.enabled = true;
    __resetClientConfigCacheForTests();
    expect(isChatEnabledForRole('founder')).toBe(true);
    expect(isChatEnabledForRole('admin')).toBe(false);
    ai.enabled = false;
  });
});
