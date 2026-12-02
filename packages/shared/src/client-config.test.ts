import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  __resetClientConfigCacheForTests,
  findClientConfigPath,
  readClientConfigSection,
} from './client-config';

afterEach(() => {
  __resetClientConfigCacheForTests();
});

function writeConfig(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'client-config-'));
  const path = join(dir, 'client.config.json');
  writeFileSync(path, content);
  return path;
}

type Read = { value: unknown } | { error: string };

const opts = (configPath?: string) => ({
  parse: (value: unknown): Read => ({ value }),
  unavailable: (error: string): Read => ({ error }),
  configPath,
});

describe('readClientConfigSection', () => {
  it("hands the parser the section's value", () => {
    const path = writeConfig(JSON.stringify({ chat: { enabledForRoles: ['founder'] } }));
    expect(readClientConfigSection('chat', opts(path))).toEqual({
      value: { enabledForRoles: ['founder'] },
    });
  });

  it('a missing section, or a non-object file, reaches the parser as undefined', () => {
    expect(readClientConfigSection('chat', opts(writeConfig('{"client":{}}')))).toEqual({
      value: undefined,
    });
    expect(readClientConfigSection('chat', opts(writeConfig('[1,2]')))).toEqual({
      value: undefined,
    });
  });

  it('a missing or malformed file goes to unavailable with the reason, never a throw', () => {
    const missing = readClientConfigSection('chat', opts(join(tmpdir(), 'nope', 'x.json')));
    expect(missing).toMatchObject({
      error: expect.stringMatching(/^client\.config\.json unreadable:/),
    });
    const broken = readClientConfigSection('chat', opts(writeConfig('{not json')));
    expect(broken).toMatchObject({ error: expect.stringMatching(/unreadable/) });
  });

  it('caches the default-path result per section; an explicit path is never cached', () => {
    const parse = vi.fn(() => 'parsed');
    const unavailable = vi.fn(() => 'unavailable');
    readClientConfigSection('spendCeilings', { parse, unavailable });
    readClientConfigSection('spendCeilings', { parse, unavailable });
    expect(parse.mock.calls.length + unavailable.mock.calls.length).toBe(1);

    const path = writeConfig('{}');
    readClientConfigSection('spendCeilings', { parse, unavailable, configPath: path });
    readClientConfigSection('spendCeilings', { parse, unavailable, configPath: path });
    expect(parse.mock.calls.length + unavailable.mock.calls.length).toBe(3);
  });

  it('the in-repo client.config.json is found and parses', () => {
    expect(readClientConfigSection('client', opts())).toMatchObject({
      value: { slug: expect.stringMatching(/^[a-z][a-z0-9-]+$/) },
    });
  });
});

describe('findClientConfigPath', () => {
  it('walks up from a nested directory to the nearest client.config.json', () => {
    const path = writeConfig('{}');
    const nested = join(path, '..', 'a', 'b');
    mkdirSync(nested, { recursive: true });
    expect(findClientConfigPath([nested])).toBe(path);
  });
});
