/**
 * Unit tests for the optimistic-state reducers.
 *
 * Pure-function tests — no jsdom, no React. The reducers are wired into
 * useOptimistic + setFailed in ChatSurface; testing them here pins the
 * append/dedup semantics so a behavior change shows up in the diff.
 */

import { describe, it, expect } from 'vitest';

import {
  pendingReducer,
  appendFailed,
  dropFailed,
  isValidIdempotencyKey,
  type OptimisticPendingMessage,
  type FailedMessage,
} from './optimistic-state';

const A: OptimisticPendingMessage = { id: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa', content: 'hi' };
const B: OptimisticPendingMessage = {
  id: 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
  content: 'hi again',
};

describe('pendingReducer', () => {
  it('appends to an empty list', () => {
    expect(pendingReducer([], A)).toEqual([A]);
  });

  it('preserves order — newest at the end', () => {
    const after = pendingReducer(pendingReducer([], A), B);
    expect(after).toEqual([A, B]);
  });

  it('does not mutate the input array', () => {
    const start: OptimisticPendingMessage[] = [];
    pendingReducer(start, A);
    expect(start).toEqual([]);
  });
});

describe('appendFailed', () => {
  it('appends to an empty list', () => {
    const f: FailedMessage = { id: A.id, content: A.content };
    expect(appendFailed([], f)).toEqual([f]);
  });

  it('replaces an existing entry with the same id (retry-of-retry case)', () => {
    const f1: FailedMessage = { id: A.id, content: 'first attempt' };
    const f2: FailedMessage = { id: A.id, content: 'second attempt body' };
    expect(appendFailed([f1], f2)).toEqual([f2]);
  });

  it('keeps unrelated failed entries when replacing', () => {
    const f1: FailedMessage = { id: A.id, content: 'a' };
    const f2: FailedMessage = { id: B.id, content: 'b' };
    const f1retry: FailedMessage = { id: A.id, content: 'a-retry' };
    expect(appendFailed([f1, f2], f1retry)).toEqual([f2, f1retry]);
  });

  it('does not mutate the input array', () => {
    const f1: FailedMessage = { id: A.id, content: 'a' };
    const start = [f1];
    appendFailed(start, { id: A.id, content: 'a-retry' });
    expect(start).toEqual([f1]);
  });
});

describe('dropFailed', () => {
  it('removes the matching entry', () => {
    const f1: FailedMessage = { id: A.id, content: 'a' };
    const f2: FailedMessage = { id: B.id, content: 'b' };
    expect(dropFailed([f1, f2], A.id)).toEqual([f2]);
  });

  it('returns the list unchanged when the id is not present', () => {
    const f2: FailedMessage = { id: B.id, content: 'b' };
    expect(dropFailed([f2], 'cccccccc-cccc-4ccc-cccc-cccccccccccc')).toEqual([f2]);
  });

  it('does not mutate the input array', () => {
    const f1: FailedMessage = { id: A.id, content: 'a' };
    const start = [f1];
    dropFailed(start, A.id);
    expect(start).toEqual([f1]);
  });
});

describe('isValidIdempotencyKey', () => {
  it('accepts a v4 UUID from crypto.randomUUID', () => {
    expect(isValidIdempotencyKey('a1b2c3d4-e5f6-4789-abcd-ef0123456789')).toBe(true);
  });

  it('accepts uppercase hex', () => {
    expect(isValidIdempotencyKey('A1B2C3D4-E5F6-4789-ABCD-EF0123456789')).toBe(true);
  });

  it('rejects a too-short string', () => {
    expect(isValidIdempotencyKey('a1b2c3d4-e5f6-4789-abcd-ef012345678')).toBe(false);
  });

  it('rejects a too-long string', () => {
    expect(isValidIdempotencyKey('a1b2c3d4-e5f6-4789-abcd-ef01234567890')).toBe(false);
  });

  it('rejects a string with the wrong shape', () => {
    expect(isValidIdempotencyKey('not-a-uuid-at-all')).toBe(false);
  });

  it('rejects non-string values', () => {
    expect(isValidIdempotencyKey(undefined)).toBe(false);
    expect(isValidIdempotencyKey(null)).toBe(false);
    expect(isValidIdempotencyKey(42)).toBe(false);
    expect(isValidIdempotencyKey({})).toBe(false);
  });

  it('rejects an empty string', () => {
    expect(isValidIdempotencyKey('')).toBe(false);
  });

  it('rejects a string with internal whitespace', () => {
    expect(isValidIdempotencyKey('a1b2c3d4 e5f6 4789 abcd ef0123456789')).toBe(false);
  });
});
