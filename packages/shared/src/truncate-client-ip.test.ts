/**
 * packages/shared/src/truncate-client-ip.test.ts
 *
 * S95 — IP truncation helper unit tests.
 */

import { describe, expect, it } from 'vitest';

import { clientIpFromForwardedFor, truncateClientIp } from './truncate-client-ip';

describe('@client/shared/truncate-client-ip', () => {
  describe('null + empty + malformed', () => {
    it('returns null on null input', () => {
      expect(truncateClientIp(null)).toBeNull();
    });

    it('returns null on undefined input', () => {
      expect(truncateClientIp(undefined)).toBeNull();
    });

    it('returns null on empty string', () => {
      expect(truncateClientIp('')).toBeNull();
    });

    it('returns null on whitespace-only string', () => {
      expect(truncateClientIp('   ')).toBeNull();
    });

    it('returns null on non-IP garbage', () => {
      expect(truncateClientIp('not an ip')).toBeNull();
    });
  });

  describe('IPv4 truncation to /16', () => {
    it('truncates a standard IPv4', () => {
      expect(truncateClientIp('203.0.113.7')).toBe('203.0.0.0/16');
    });

    it('truncates 10.x.x.x private range', () => {
      expect(truncateClientIp('10.0.0.1')).toBe('10.0.0.0/16');
    });

    it('truncates 192.168.x.x private range', () => {
      expect(truncateClientIp('192.168.50.100')).toBe('192.168.0.0/16');
    });

    it('rejects octet > 255', () => {
      expect(truncateClientIp('256.0.0.0')).toBeNull();
    });

    it('rejects only-3-octet input', () => {
      expect(truncateClientIp('203.0.113')).toBeNull();
    });

    it('rejects 5-octet input', () => {
      expect(truncateClientIp('203.0.113.7.99')).toBeNull();
    });

    it('rejects non-numeric octet', () => {
      expect(truncateClientIp('203.0.foo.7')).toBeNull();
    });
  });

  describe('IPv6 truncation to /48', () => {
    it('truncates a fully-expanded IPv6', () => {
      expect(truncateClientIp('2001:db8:abcd:1234:5678:9abc:def0:1234')).toBe('2001:db8:abcd::/48');
    });

    it('truncates a :: shorthand IPv6', () => {
      expect(truncateClientIp('2001:db8::1')).toBe('2001:db8:0::/48');
    });

    it('truncates loopback ::1', () => {
      expect(truncateClientIp('::1')).toBe('0:0:0::/48');
    });

    it('truncates fe80:: link-local', () => {
      expect(truncateClientIp('fe80::')).toBe('fe80:0:0::/48');
    });

    it('strips zone identifier (RFC 4007)', () => {
      expect(truncateClientIp('fe80::1%eth0')).toBe('fe80:0:0::/48');
    });

    it('lowercases hex digits in the truncated form', () => {
      expect(truncateClientIp('2001:DB8:ABCD::1')).toBe('2001:db8:abcd::/48');
    });

    it('rejects too-many-groups malformed input', () => {
      expect(truncateClientIp('1:2:3:4:5:6:7:8:9')).toBeNull();
    });

    it('rejects multiple :: shorthands', () => {
      expect(truncateClientIp('2001::db8::1')).toBeNull();
    });

    it('rejects non-hex group', () => {
      expect(truncateClientIp('2001:db8:abcd:zzzz::1')).toBeNull();
    });
  });

  describe('comma-separated x-forwarded-for', () => {
    it('LOAD-BEARING: ignores client-supplied entries on the left', () => {
      // A client sends "X-Forwarded-For: 1.2.3.4"; nginx appends the real address.
      expect(truncateClientIp('1.2.3.4, 203.0.113.7')).toBe('203.0.0.0/16');
    });

    it('skips our own loopback proxy hops on the right', () => {
      expect(truncateClientIp('1.2.3.4, 203.0.113.7, 127.0.0.1, 127.0.0.1')).toBe('203.0.0.0/16');
      expect(truncateClientIp('203.0.113.7, ::1, ::ffff:127.0.0.1')).toBe('203.0.0.0/16');
    });

    it('picks the right-most non-loopback IPv6', () => {
      expect(truncateClientIp('2001:db8::1, 2001:db8::2')).toBe('2001:db8:0::/48');
    });

    it('trims whitespace and ignores empty entries', () => {
      expect(truncateClientIp('  10.0.0.1  ,, 203.0.113.7 , ')).toBe('203.0.0.0/16');
    });

    it('a loopback-only chain is the server itself', () => {
      expect(clientIpFromForwardedFor('127.0.0.1, 127.0.0.2')).toBe('127.0.0.2');
    });

    it('returns null when the trusted entry is malformed, never falling back left', () => {
      expect(truncateClientIp('203.0.113.7, not-an-ip')).toBeNull();
    });
  });
});
