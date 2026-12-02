/**
 * Production pool config gate. Locks the production mysql2
 * pool's timezone + charset pinning so the extension's byte-faithful datetime
 * echo + 4-byte/emoji metadata round-trip can never silently regress.
 *
 * Pure unit test — mysql2 + drizzle are mocked, no DB / no network. Asserts
 * the `mysql.createPool(...)` call shape, NOT a live connection.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const createPoolMock = vi.fn((_opts?: Record<string, unknown>) => ({ __pool: true }));

vi.mock('mysql2/promise', () => ({
  default: { createPool: createPoolMock },
}));

vi.mock('drizzle-orm/mysql2', () => ({
  drizzle: vi.fn(() => ({ __drizzle: true })),
}));

describe('production pool config — timezone/charset pin', () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    createPoolMock.mockClear();
    process.env.DATABASE_URL = 'mysql://u:p@127.0.0.1:3306/client_dev';
    delete process.env.DATABASE_TIMEZONE;
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it('pins timezone:"Z" (UTC) and charset:"utf8mb4" by default', async () => {
    const { getRawDb } = await import('./index');
    getRawDb(); // first access triggers the lazy createPool

    expect(createPoolMock).toHaveBeenCalledTimes(1);
    const opts = (createPoolMock.mock.calls[0]?.[0] ?? {}) as Record<string, unknown>;
    expect(opts.timezone).toBe('Z');
    expect(opts.charset).toBe('utf8mb4');
    // The DATABASE_URL is still passed through verbatim as `uri`.
    expect(opts.uri).toBe('mysql://u:p@127.0.0.1:3306/client_dev');
  });

  it('honors DATABASE_TIMEZONE override (instant code-free revert lever)', async () => {
    process.env.DATABASE_TIMEZONE = 'local';
    const { getRawDb } = await import('./index');
    getRawDb();

    const opts = (createPoolMock.mock.calls[0]?.[0] ?? {}) as Record<string, unknown>;
    expect(opts.timezone).toBe('local');
    // charset stays pinned regardless of the timezone override.
    expect(opts.charset).toBe('utf8mb4');
  });
});
