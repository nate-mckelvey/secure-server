/**
 * packages/shared/src/client-config.ts
 *
 * The one reader for `client.config.json`, the per-client versioned config
 * that ships with every deploy. Each consumer owns one top-level section
 * and a parser for it:
 *
 *   spendCeilings   spend-ceilings.ts        per-agent cost caps
 *   chat            apps/web/lib/chat/chat-access.ts   who may open /chat
 *   devjock         config-drift/expected-config.ts    pinned agent expectations
 *
 *   readClientConfigSection('spendCeilings', {
 *     parse: (section) => …,          // the section's value; undefined if absent
 *     unavailable: (error) => …,      // file missing or unreadable
 *   })
 *
 * NEVER throws — a missing or broken file is handed to `unavailable` with a
 * human-readable reason, and each parser turns malformed content into its
 * own safe default. Results are cached for the process lifetime (the file
 * ships with the deploy, so a change is a restart); an explicit
 * `configPath` (tests, tooling) bypasses the cache.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export const CLIENT_CONFIG_FILENAME = 'client.config.json';

/**
 * Locate `client.config.json` by walking UP from each start directory
 * (defaults: this module's directory, then process.cwd()). Walking up makes
 * the loader immune to the cwd differences between `vitest` at repo root,
 * `tsx` inside apps/scheduler, and ad-hoc node invocations.
 */
export function findClientConfigPath(startDirs?: readonly string[]): string | null {
  const starts =
    startDirs ??
    [typeof __dirname === 'string' ? __dirname : null, process.cwd()].filter(
      (d): d is string => d !== null
    );
  for (const start of starts) {
    let dir = resolve(start);
    for (let i = 0; i < 10; i++) {
      const candidate = join(dir, CLIENT_CONFIG_FILENAME);
      if (existsSync(candidate)) return candidate;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

type FileRead = { ok: true; file: unknown } | { ok: false; error: string };

function readFile(configPath: string | null): FileRead {
  if (!configPath) {
    return { ok: false, error: `${CLIENT_CONFIG_FILENAME} not found (searched upward)` };
  }
  try {
    return { ok: true, file: JSON.parse(readFileSync(configPath, 'utf8')) as unknown };
  } catch (err) {
    return {
      ok: false,
      error: `${CLIENT_CONFIG_FILENAME} unreadable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

let cachedFile: FileRead | null = null;
const cachedSections = new Map<string, unknown>();

/** Test hook — forget the cached file and every cached section. */
export function __resetClientConfigCacheForTests(): void {
  cachedFile = null;
  cachedSections.clear();
}

export function readClientConfigSection<T>(
  section: string,
  opts: {
    parse: (value: unknown) => T;
    unavailable: (error: string) => T;
    configPath?: string;
  }
): T {
  const { configPath } = opts;
  const explicit = configPath !== undefined;
  if (!explicit && cachedSections.has(section)) return cachedSections.get(section) as T;

  let read: FileRead;
  if (configPath !== undefined) {
    read = readFile(configPath);
  } else {
    cachedFile ??= readFile(findClientConfigPath());
    read = cachedFile;
  }

  const value = read.ok
    ? opts.parse(
        read.file && typeof read.file === 'object' && !Array.isArray(read.file)
          ? (read.file as Record<string, unknown>)[section]
          : undefined
      )
    : opts.unavailable(read.error);

  if (!explicit) cachedSections.set(section, value);
  return value;
}
