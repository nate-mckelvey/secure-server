import { describe, it, expect } from 'vitest';

import { MISSING_DATE, formatDate, formatDateTime, formatDateTimeMinutes, toYmd } from './date';
import { sameEmail } from '../same-email';
import { positiveIntArg, requireString } from '../mcp/types';

const D = new Date('2026-10-29T14:05:09.123Z');

describe('date formatting (always UTC)', () => {
  it('formats a Date at each precision', () => {
    expect(formatDate(D)).toBe('2026-10-29');
    expect(formatDateTimeMinutes(D)).toBe('2026-10-29 14:05 UTC');
    expect(formatDateTime(D)).toBe('2026-10-29 14:05:09 UTC');
    expect(toYmd(D)).toBe('2026-10-29');
  });

  it('accepts an ISO string (client components receive serialized dates)', () => {
    expect(formatDate('2026-10-29T23:30:00.000Z')).toBe('2026-10-29');
  });

  it('prints a dash for missing or invalid input', () => {
    for (const bad of [null, undefined, '', 'not a date', new Date('nope')]) {
      expect(formatDate(bad)).toBe(MISSING_DATE);
      expect(formatDateTime(bad)).toBe(MISSING_DATE);
      expect(formatDateTimeMinutes(bad)).toBe(MISSING_DATE);
    }
  });
});

describe('sameEmail', () => {
  it('ignores case and surrounding space, and is never true for a missing side', () => {
    expect(sameEmail(' Ops@Client.test', 'ops@client.test ')).toBe(true);
    expect(sameEmail('ops@client.test', 'sales@client.test')).toBe(false);
    expect(sameEmail(null, null)).toBe(false);
    expect(sameEmail('', '')).toBe(false);
  });
});

describe('MCP argument coercion', () => {
  it('requireString trims, refuses blanks and non-strings, and caps when asked', () => {
    expect(requireString('  hi  ')).toBe('hi');
    expect(requireString('   ')).toBeNull();
    expect(requireString(42)).toBeNull();
    expect(requireString('abcdef', 3)).toBe('abc');
  });

  it('positiveIntArg accepts positive integers as numbers or numeric strings', () => {
    expect(positiveIntArg(7)).toBe(7);
    expect(positiveIntArg(' 12 ')).toBe(12);
    for (const bad of [0, -1, 1.5, '1.5', 'x', '', null, undefined]) {
      expect(positiveIntArg(bad)).toBeNull();
    }
  });
});
