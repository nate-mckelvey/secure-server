/**
 * Static config tests for the chat-prose sanitizer schema.
 *
 * These don't render anything — they just assert the schema's shape so a
 * future edit can't accidentally re-introduce an image tag, loosen the
 * href protocol allowlist, or drop a tag the agents actively use.
 */

import { describe, it, expect } from 'vitest';

import { chatProseSchema } from './markdown-schema';

describe('chatProseSchema', () => {
  it('drops image-bearing tags', () => {
    const dropped = ['img', 'picture', 'source'];
    for (const tag of dropped) {
      expect(chatProseSchema.tagNames ?? []).not.toContain(tag);
    }
  });

  it('drops collapsible tags (details/summary)', () => {
    expect(chatProseSchema.tagNames ?? []).not.toContain('details');
    expect(chatProseSchema.tagNames ?? []).not.toContain('summary');
  });

  it('keeps the prose tags agents actually use', () => {
    const required = [
      'a',
      'p',
      'br',
      'strong',
      'em',
      'del',
      'code',
      'pre',
      'blockquote',
      'ul',
      'ol',
      'li',
      'h1',
      'h2',
      'h3',
      'h4',
      'h5',
      'h6',
      'hr',
      'table',
      'thead',
      'tbody',
      'tr',
      'th',
      'td',
    ];
    for (const tag of required) {
      expect(chatProseSchema.tagNames ?? []).toContain(tag);
    }
  });

  it('restricts href protocols to http/https/mailto', () => {
    expect(chatProseSchema.protocols?.href).toEqual(['http', 'https', 'mailto']);
  });

  it('strips footnote-only attributes from <a>', () => {
    const aAttrs = chatProseSchema.attributes?.a ?? [];
    expect(aAttrs).not.toContain('dataFootnoteBackref');
    expect(aAttrs).not.toContain('dataFootnoteRef');
    // The footnote-className tuple should be gone too.
    const hasFootnoteClassName = aAttrs.some(
      (a: unknown) => Array.isArray(a) && a[0] === 'className' && a[1] === 'data-footnote-backref'
    );
    expect(hasFootnoteClassName).toBe(false);
  });

  it('keeps href as an allowed <a> attribute', () => {
    const aAttrs = chatProseSchema.attributes?.a ?? [];
    expect(aAttrs).toContain('href');
  });

  it('does not allow image attributes (img dropped from tags)', () => {
    expect(chatProseSchema.attributes?.img).toBeUndefined();
  });

  it('still strips <script> via the inherited strip list', () => {
    expect(chatProseSchema.strip ?? []).toContain('script');
  });
});
