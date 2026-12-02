/**
 * Unit tests for the scroll-pin decision helpers.
 *
 * Pure-function tests — no jsdom, no DOM, no React. Exercises the four
 * branches of decidePin (user-driven insert, server-driven insert near
 * bottom, server-driven insert far from bottom, no growth) plus the
 * boundary cases for isNearBottom.
 */

import { describe, it, expect } from 'vitest';

import { decidePin, isNearBottom, DEFAULT_NEAR_BOTTOM_PX, type ScrollMetrics } from './scroll-pin';

const AT_BOTTOM: ScrollMetrics = { scrollHeight: 1000, scrollTop: 900, clientHeight: 100 };
const NEAR_BOTTOM_50: ScrollMetrics = { scrollHeight: 1000, scrollTop: 850, clientHeight: 100 };
const FAR_FROM_BOTTOM: ScrollMetrics = { scrollHeight: 2000, scrollTop: 100, clientHeight: 100 };

describe('isNearBottom', () => {
  it('returns true when distance is exactly zero', () => {
    expect(isNearBottom(AT_BOTTOM, 100)).toBe(true);
  });

  it('returns true when distance is below the threshold', () => {
    expect(isNearBottom(NEAR_BOTTOM_50, 100)).toBe(true);
  });

  it('returns true when distance equals the threshold (inclusive)', () => {
    const exactly100: ScrollMetrics = { scrollHeight: 1000, scrollTop: 800, clientHeight: 100 };
    expect(isNearBottom(exactly100, 100)).toBe(true);
  });

  it('returns false when distance exceeds the threshold', () => {
    const just_over: ScrollMetrics = { scrollHeight: 1000, scrollTop: 799, clientHeight: 100 };
    expect(isNearBottom(just_over, 100)).toBe(false);
  });

  it('returns false when far above the bottom', () => {
    expect(isNearBottom(FAR_FROM_BOTTOM, 100)).toBe(false);
  });

  it('handles a zero-height container without throwing', () => {
    const zero: ScrollMetrics = { scrollHeight: 0, scrollTop: 0, clientHeight: 0 };
    expect(isNearBottom(zero, 100)).toBe(true);
  });
});

describe('decidePin', () => {
  it('pins unconditionally when optimistic count grew (user-driven insert)', () => {
    expect(
      decidePin({
        prevOptimisticCount: 0,
        nextOptimisticCount: 1,
        prevMessageCount: 4,
        nextMessageCount: 4,
        scroll: FAR_FROM_BOTTOM,
        nearBottomThresholdPx: DEFAULT_NEAR_BOTTOM_PX,
      })
    ).toBe('pin');
  });

  it('still pins on optimistic growth even if user is far from bottom', () => {
    expect(
      decidePin({
        prevOptimisticCount: 0,
        nextOptimisticCount: 1,
        prevMessageCount: 50,
        nextMessageCount: 50,
        scroll: { scrollHeight: 100000, scrollTop: 0, clientHeight: 500 },
        nearBottomThresholdPx: DEFAULT_NEAR_BOTTOM_PX,
      })
    ).toBe('pin');
  });

  it('pins when message count grew AND user is near bottom', () => {
    expect(
      decidePin({
        prevOptimisticCount: 1,
        nextOptimisticCount: 0,
        prevMessageCount: 4,
        nextMessageCount: 6,
        scroll: NEAR_BOTTOM_50,
        nearBottomThresholdPx: DEFAULT_NEAR_BOTTOM_PX,
      })
    ).toBe('pin');
  });

  it('leaves scroll alone when message count grew but user is far from bottom', () => {
    expect(
      decidePin({
        prevOptimisticCount: 1,
        nextOptimisticCount: 0,
        prevMessageCount: 4,
        nextMessageCount: 6,
        scroll: FAR_FROM_BOTTOM,
        nearBottomThresholdPx: DEFAULT_NEAR_BOTTOM_PX,
      })
    ).toBe('leave');
  });

  it('does nothing when neither count grew', () => {
    expect(
      decidePin({
        prevOptimisticCount: 1,
        nextOptimisticCount: 1,
        prevMessageCount: 4,
        nextMessageCount: 4,
        scroll: AT_BOTTOM,
        nearBottomThresholdPx: DEFAULT_NEAR_BOTTOM_PX,
      })
    ).toBe('leave');
  });

  it('does nothing when optimistic count shrank (e.g., reconciled to persisted) and message count was unchanged', () => {
    expect(
      decidePin({
        prevOptimisticCount: 2,
        nextOptimisticCount: 0,
        prevMessageCount: 4,
        nextMessageCount: 4,
        scroll: AT_BOTTOM,
        nearBottomThresholdPx: DEFAULT_NEAR_BOTTOM_PX,
      })
    ).toBe('leave');
  });

  it('uses a custom threshold when supplied', () => {
    // 75px from bottom, threshold 50 → far enough to leave alone.
    const m: ScrollMetrics = { scrollHeight: 1000, scrollTop: 825, clientHeight: 100 };
    expect(
      decidePin({
        prevOptimisticCount: 0,
        nextOptimisticCount: 0,
        prevMessageCount: 4,
        nextMessageCount: 5,
        scroll: m,
        nearBottomThresholdPx: 50,
      })
    ).toBe('leave');
  });

  it('routes optimistic→persisted reconciliation through the messageGrew branch', () => {
    // Optimistic pending was 1, server count was 4. After reconciliation:
    // optimistic 0, server 6 (1 user turn + 1 assistant turn). User was at
    // bottom when they sent → still near bottom now → pin.
    expect(
      decidePin({
        prevOptimisticCount: 1,
        nextOptimisticCount: 0,
        prevMessageCount: 4,
        nextMessageCount: 6,
        scroll: NEAR_BOTTOM_50,
        nearBottomThresholdPx: DEFAULT_NEAR_BOTTOM_PX,
      })
    ).toBe('pin');
  });
});
