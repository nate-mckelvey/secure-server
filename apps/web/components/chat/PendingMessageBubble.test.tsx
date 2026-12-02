/**
 * Render-output tests for PendingMessageBubble.
 *
 * Same strategy as MarkdownProse.test.tsx: renderToStaticMarkup, then
 * assert on the resulting HTML. No jsdom, no DOM, no interaction —
 * interaction is covered by the manual smoke since we don't ship
 * @testing-library/react in the apps/web deps.
 *
 * Pins the visual contract:
 *   - pending → 60% opacity bubble + "Sending…" caption
 *   - failed → destructive border on bubble + retry button + "Failed
 *     to send." caption
 *   - content survives whitespace-pre-wrap escaping
 */

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect } from 'vitest';

import { PendingMessageBubble } from './PendingMessageBubble';

describe('PendingMessageBubble — pending state', () => {
  const html = renderToStaticMarkup(
    <PendingMessageBubble content="hello world" status="pending" />
  );

  it('renders the user-side "You" caption', () => {
    expect(html).toContain('You');
  });

  it('renders the message content', () => {
    expect(html).toContain('hello world');
  });

  it('applies the opacity-60 class for the pending bubble', () => {
    expect(html).toContain('opacity-60');
  });

  it('does NOT apply the destructive border', () => {
    expect(html).not.toContain('border-destructive');
  });

  it('renders the "Sending…" caption', () => {
    expect(html).toContain('Sending');
  });

  it('does NOT render a retry button', () => {
    expect(html).not.toContain('Tap to retry');
  });
});

describe('PendingMessageBubble — failed state', () => {
  const html = renderToStaticMarkup(
    <PendingMessageBubble content="oops" status="failed" onRetry={() => {}} />
  );

  it('renders the message content', () => {
    expect(html).toContain('oops');
  });

  it('applies the destructive border to the bubble', () => {
    expect(html).toContain('border-destructive');
  });

  it('does NOT apply the pending opacity', () => {
    expect(html).not.toContain('opacity-60');
  });

  it('renders the failed caption', () => {
    expect(html).toContain('Failed to send');
  });

  it('renders a retry button', () => {
    expect(html).toContain('Tap to retry');
  });
});

describe('PendingMessageBubble — retry disabled', () => {
  const html = renderToStaticMarkup(
    <PendingMessageBubble content="x" status="failed" onRetry={() => {}} retryDisabled />
  );

  it('renders the retry button as disabled', () => {
    expect(html).toContain('Tap to retry');
    expect(html).toContain('disabled');
  });
});

describe('PendingMessageBubble — content escaping', () => {
  it('escapes HTML entities in user content', () => {
    const html = renderToStaticMarkup(
      <PendingMessageBubble content="<script>alert('x')</script>" status="pending" />
    );
    // React's default escaping turns < into &lt; etc. so the literal
    // <script> tag does NOT appear in the markup.
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('preserves multi-line content via whitespace-pre-wrap', () => {
    const html = renderToStaticMarkup(
      <PendingMessageBubble content={'line one\nline two'} status="pending" />
    );
    expect(html).toContain('whitespace-pre-wrap');
    expect(html).toContain('line one\nline two');
  });
});
