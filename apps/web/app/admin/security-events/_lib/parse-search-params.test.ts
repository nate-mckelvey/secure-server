import { describe, it, expect } from 'vitest';

import { escapeLikePrefix } from '@/lib/admin/load-security-events';
import { parseSearchParams, securityEventsHref } from './parse-search-params';

describe('parseSearchParams — /admin/security-events', () => {
  it('defaults to trailing 30 days, every severity, every type, page 1', () => {
    const f = parseSearchParams({});
    expect(f.period.preset).toBe('trailing_30d');
    expect(f.severity).toBe('all');
    expect(f.eventTypePrefix).toBeUndefined();
    expect(f.page).toBe(1);
  });

  it('accepts each severity and rejects anything else', () => {
    for (const severity of ['low', 'medium', 'high', 'critical'] as const) {
      expect(parseSearchParams({ severity }).severity).toBe(severity);
    }
    expect(parseSearchParams({ severity: 'severe' }).severity).toBe('all');
  });

  it('trims the event-type prefix and treats blank as no filter', () => {
    expect(parseSearchParams({ eventType: '  auth.2fa ' }).eventTypePrefix).toBe('auth.2fa');
    expect(parseSearchParams({ eventType: '   ' }).eventTypePrefix).toBeUndefined();
  });

  it('caps the event-type prefix length', () => {
    expect(parseSearchParams({ eventType: 'x'.repeat(500) }).eventTypePrefix).toHaveLength(100);
  });

  it('parses page and ignores junk', () => {
    expect(parseSearchParams({ page: '4' }).page).toBe(4);
    expect(parseSearchParams({ page: '0' }).page).toBe(1);
    expect(parseSearchParams({ page: '-2' }).page).toBe(1);
  });

  it('round-trips through securityEventsHref', () => {
    const f = parseSearchParams({ severity: 'high', eventType: 'auth.', page: '2' });
    const href = securityEventsHref(f);
    expect(href).toBe('/admin/security-events?severity=high&eventType=auth.&page=2');
    const params = Object.fromEntries(new URL(href, 'https://x.test').searchParams);
    const back = parseSearchParams(params);
    expect(back.period.preset).toBe(f.period.preset);
    expect(back).toMatchObject({ severity: 'high', eventTypePrefix: 'auth.', page: 2 });
  });

  it('defaults serialize to the bare path', () => {
    expect(securityEventsHref(parseSearchParams({}))).toBe('/admin/security-events');
  });
});

describe('escapeLikePrefix', () => {
  it('appends the wildcard and escapes LIKE metacharacters in the typed prefix', () => {
    expect(escapeLikePrefix('auth.')).toBe('auth.%');
    expect(escapeLikePrefix('rate_limit')).toBe('rate\\_limit%');
    expect(escapeLikePrefix('100%')).toBe('100\\%%');
  });
});
