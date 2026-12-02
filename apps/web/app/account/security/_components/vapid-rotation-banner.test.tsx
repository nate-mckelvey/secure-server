/**
 * Server-component render tests for VapidRotationBanner.
 *
 * Strategy: render to a static HTML string with `renderToStaticMarkup`,
 * then assert on the resulting markup. Mirrors the
 * `apps/web/components/chat/MarkdownProse.test.tsx` convention — no
 * jsdom, no React Testing Library.
 *
 * Note: `<time dateTime={...}>` in JSX renders as `dateTime` (camelCase
 * preserved) in `renderToStaticMarkup`, not lowercase `datetime` — test
 * regex needs `/i` flag (JSX-TIME-DATETIME-PRESERVES-CAMELCASE codified
 * inline at S128).
 */

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect } from 'vitest';

import { VapidRotationBanner } from './vapid-rotation-banner';
import type { VapidRotationBannerConfig } from '../_lib/vapid-rotation-banner-config';

const CUTOVER_ISO = '2026-07-20T04:00:00Z';
const validConfig: VapidRotationBannerConfig = {
  cutoverAtUtcMs: Date.parse(CUTOVER_ISO),
  cutoverAtIso: CUTOVER_ISO,
};

describe('VapidRotationBanner', () => {
  it('renders nothing when config is null', () => {
    const html = renderToStaticMarkup(<VapidRotationBanner config={null} />);
    expect(html).toBe('');
  });

  it('renders an aside with role="status" + aria-live="polite" when config is non-null', () => {
    const html = renderToStaticMarkup(<VapidRotationBanner config={validConfig} />);
    expect(html).toMatch(/<aside[^>]*role="status"/);
    expect(html).toMatch(/<aside[^>]*aria-live="polite"/);
  });

  it('renders the cutover timestamp in human-readable UTC format', () => {
    const html = renderToStaticMarkup(<VapidRotationBanner config={validConfig} />);
    expect(html).toContain('2026-07-20 04:00 UTC');
  });

  it('embeds the machine-readable cutover ISO via <time datetime=...>', () => {
    const html = renderToStaticMarkup(<VapidRotationBanner config={validConfig} />);
    expect(html).toMatch(/<time\s+datetime="2026-07-20T04:00:00Z"/i);
  });

  it('mentions the re-enable user-action requirement (not "signed out briefly")', () => {
    const html = renderToStaticMarkup(<VapidRotationBanner config={validConfig} />);
    expect(html).toContain('re-enable push notifications');
    // Negative: must NOT borrow AUTH_SECRET banner copy — VAPID rotation
    // is re-enroll semantics, not sign-out semantics.
    expect(html).not.toContain('signed out briefly');
  });

  it('links to support@example.com for questions', () => {
    const html = renderToStaticMarkup(<VapidRotationBanner config={validConfig} />);
    expect(html).toMatch(/<a[^>]*href="mailto:support@example.com"/);
  });

  it('is NOT dismissible (no button, no close control)', () => {
    const html = renderToStaticMarkup(<VapidRotationBanner config={validConfig} />);
    expect(html).not.toMatch(/<button/i);
    expect(html.toLowerCase()).not.toContain('dismiss');
    expect(html.toLowerCase()).not.toContain('close');
  });

  it('carries a stable test-id for downstream automation hooks', () => {
    const html = renderToStaticMarkup(<VapidRotationBanner config={validConfig} />);
    expect(html).toMatch(/data-testid="vapid-rotation-banner"/);
  });
});
