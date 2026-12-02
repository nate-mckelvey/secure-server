/**
 * Render-output tests for MarkdownProse.
 *
 * Strategy: render to a static HTML string with renderToStaticMarkup, then
 * assert on the resulting markup. No DOM, no jsdom — just string matching.
 *
 * Two-axis coverage:
 *   - Happy paths: the markdown idioms agents actually produce
 *     (bold/italic/lists/links/code/blockquotes/headings/GFM tables/
 *     task lists), plus the existing chat-5 prose patterns to lock in
 *     backwards compat.
 *   - Adversarial: every XSS / unsafe-link variant the sanitizer must
 *     block — raw <script>, raw <iframe>, javascript: URL on a markdown
 *     link, data: URL on a markdown link, raw HTML wrappers, and
 *     `<img>` (which the schema drops entirely).
 *
 * The test asserts on substrings rather than full HTML equality so that
 * incidental classname tweaks don't break tests — but every adversarial
 * test asserts on the absence of dangerous outputs (no `<script>`, no
 * `javascript:`, no `<img>`, etc.).
 */

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect } from 'vitest';

import { MarkdownProse } from './MarkdownProse';

function render(content: string): string {
  return renderToStaticMarkup(<MarkdownProse content={content} />);
}

describe('MarkdownProse — happy paths', () => {
  it('renders plain text as a paragraph', () => {
    const html = render('Hello world.');
    expect(html).toContain('<p');
    expect(html).toContain('Hello world.');
  });

  it('renders **bold** as <strong>', () => {
    const html = render('This is **important**.');
    expect(html).toMatch(/<strong[^>]*>important<\/strong>/);
  });

  it('renders *italic* as <em>', () => {
    const html = render('This is *important*.');
    expect(html).toMatch(/<em[^>]*>important<\/em>/);
  });

  it('renders ~~strikethrough~~ via GFM', () => {
    const html = render('This is ~~old news~~.');
    expect(html).toMatch(/<del[^>]*>old news<\/del>/);
  });

  it('renders inline `code` as <code>', () => {
    const html = render('Run `pnpm test` first.');
    expect(html).toMatch(/<code[^>]*>pnpm test<\/code>/);
  });

  it('renders fenced code blocks as <pre><code>', () => {
    const html = render('```\nnpm install\n```');
    expect(html).toContain('<pre');
    expect(html).toContain('<code');
    expect(html).toContain('npm install');
  });

  it('renders unordered lists as <ul><li>', () => {
    const html = render('- one\n- two\n- three');
    expect(html).toContain('<ul');
    const liCount = (html.match(/<li/g) ?? []).length;
    expect(liCount).toBe(3);
  });

  it('renders ordered lists as <ol><li>', () => {
    const html = render('1. one\n2. two\n3. three');
    expect(html).toContain('<ol');
    const liCount = (html.match(/<li/g) ?? []).length;
    expect(liCount).toBe(3);
  });

  it('renders blockquotes as <blockquote>', () => {
    const html = render('> a wise saying');
    expect(html).toContain('<blockquote');
    expect(html).toContain('a wise saying');
  });

  it('renders headings as <h1>..<h3>', () => {
    expect(render('# Big heading')).toMatch(/<h1[^>]*>Big heading<\/h1>/);
    expect(render('## Medium heading')).toMatch(/<h2[^>]*>Medium heading<\/h2>/);
    expect(render('### Small heading')).toMatch(/<h3[^>]*>Small heading<\/h3>/);
  });

  it('renders a markdown link as a safe <a>', () => {
    const html = render('See [portal](https://portal.example.com) for details.');
    expect(html).toContain('href="https://portal.example.com"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer nofollow"');
    expect(html).toContain('>portal</a>');
  });

  it('renders mailto links safely', () => {
    const html = render('Email [us](mailto:hi@example.com).');
    expect(html).toContain('href="mailto:hi@example.com"');
    expect(html).toContain('target="_blank"');
  });

  it('renders GFM tables as <table>', () => {
    const md = [
      '| Col A | Col B |',
      '|-------|-------|',
      '| a1    | b1    |',
      '| a2    | b2    |',
    ].join('\n');
    const html = render(md);
    expect(html).toContain('<table');
    expect(html).toContain('<thead');
    expect(html).toContain('<tbody');
    expect(html).toMatch(/<th[^>]*>Col A<\/th>/);
    expect(html).toMatch(/<td[^>]*>a1<\/td>/);
  });

  it('renders GFM task list items', () => {
    const html = render('- [x] done\n- [ ] todo');
    // GFM task lists insert a <input type="checkbox"> per item.
    const inputCount = (html.match(/<input/g) ?? []).length;
    expect(inputCount).toBe(2);
    expect(html).toContain('checked');
    expect(html).toContain('disabled');
  });

  it('renders blank-line paragraph breaks correctly', () => {
    const html = render('First paragraph.\n\nSecond paragraph.');
    const pCount = (html.match(/<p/g) ?? []).length;
    expect(pCount).toBe(2);
    expect(html).toContain('First paragraph.');
    expect(html).toContain('Second paragraph.');
  });
});

describe('MarkdownProse — chat 5 backwards compat', () => {
  it('renders **Best guesses based on what you have shared:** as bold', () => {
    const html = render('**Best guesses based on what you have shared:**');
    expect(html).toMatch(/<strong[^>]*>Best guesses based on what you have shared:<\/strong>/);
  });

  it('renders nested *italic* inside **bold** correctly', () => {
    const html = render('**What does your software do that accounting-firm tools *do not*?**');
    expect(html).toMatch(/<strong[^>]*>/);
    expect(html).toMatch(/<em[^>]*>do not<\/em>/);
  });

  it('renders dash-bullet lists from chat 5', () => {
    const md =
      '- The accounting firms operations manager\n- The founding partner\n- The senior accountant';
    const html = render(md);
    expect(html).toContain('<ul');
    expect((html.match(/<li/g) ?? []).length).toBe(3);
  });

  it('renders the order-confirmation system-style assistant string identically', () => {
    // id=75 from chat 5: "✓ Your order is confirmed. Welcome aboard."
    const html = render('✓ Your order is confirmed. Welcome aboard.');
    expect(html).toContain('✓ Your order is confirmed. Welcome aboard.');
    // No HTML markup beyond the wrapping <p>.
    expect(html).not.toMatch(/<(?!\/?p\b)[a-z]/i);
  });
});

describe('MarkdownProse — adversarial / sanitizer', () => {
  it('strips raw <script> tags (the dangerous part is the tag, not the text)', () => {
    // skipHtml drops the tag-interpretation, leaving inner text as prose.
    // That is safe — `alert(1)` rendered as text in a <p> can't execute.
    // The asserted invariant is: no <script> element survives into output.
    const html = render('Hello <script>alert(1)</script> world');
    expect(html).not.toContain('<script');
    // And nothing executable wraps the leftover text either.
    expect(html).not.toMatch(/<\w+[^>]*\bon\w+=/i); // no on*= handlers
  });

  it('strips raw <iframe> tags (text content remains as harmless prose)', () => {
    // Same skipHtml semantics: the <iframe> element is gone; any inner
    // text would survive but is now plain prose, not an active element.
    const html = render('<iframe src="https://evil.example.com">danger</iframe>');
    expect(html).not.toContain('<iframe');
    expect(html).not.toContain('src="https://evil.example.com"');
  });

  it('strips raw <img> tags (no images allowed)', () => {
    const html = render('<img src="https://evil.example.com/pixel.gif" onerror="alert(1)">');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('onerror');
    expect(html).not.toContain('alert(1)');
  });

  it('strips markdown image syntax (no images allowed)', () => {
    const html = render('![alt](https://evil.example.com/pixel.gif)');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('evil.example.com');
  });

  it('strips javascript: URL on a markdown link', () => {
    const html = render('[click me](javascript:alert(1))');
    // The href should be removed (rendered without href, or replaced with empty).
    expect(html).not.toMatch(/href="javascript:/i);
    expect(html).not.toContain('alert(1)');
  });

  it('strips data: URL on a markdown link', () => {
    const html = render('[click me](data:text/html,<script>alert(1)</script>)');
    expect(html).not.toMatch(/href="data:/i);
    expect(html).not.toContain('<script');
    expect(html).not.toContain('alert(1)');
  });

  it('strips file: URL on a markdown link', () => {
    const html = render('[local](file:///etc/passwd)');
    expect(html).not.toMatch(/href="file:/i);
  });

  it('keeps an http://example.com link safe (target=_blank, rel set)', () => {
    const html = render('[ok](http://example.com)');
    expect(html).toContain('href="http://example.com"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer nofollow"');
  });

  it('strips a raw <a onclick=...> attempt', () => {
    const html = render('<a href="https://example.com" onclick="alert(1)">x</a>');
    expect(html).not.toContain('onclick');
    expect(html).not.toContain('alert(1)');
  });

  it('strips raw <style> blocks', () => {
    // <style> on its own line is parsed as block-level HTML and dropped
    // entirely under skipHtml. Adjacent prose on a separate paragraph
    // survives — confirm both.
    const html = render('<style>body { background: red; }</style>\n\nHello');
    expect(html).not.toContain('<style');
    expect(html).not.toContain('background: red');
    expect(html).toContain('Hello');
  });

  it('strips a <details> block (collapsible UI not allowed)', () => {
    const html = render('<details><summary>peek</summary>secret</details>');
    expect(html).not.toContain('<details');
    expect(html).not.toContain('<summary');
  });

  it('renders mixed safe + unsafe content with safe parts intact', () => {
    const md = ['Here is a plan:', '', '<script>alert(1)</script>', '', '- one', '- two'].join(
      '\n'
    );
    const html = render(md);
    expect(html).not.toContain('<script');
    expect(html).not.toContain('alert(1)');
    expect(html).toContain('Here is a plan:');
    expect(html).toContain('<ul');
    expect((html.match(/<li/g) ?? []).length).toBe(2);
  });
});
