/**
 * Server-component render tests for AuthSecretRotationBanner.
 *
 * Strategy: render to a static HTML string with `renderToStaticMarkup`,
 * then assert on the resulting markup. Mirrors the
 * `apps/web/components/chat/MarkdownProse.test.tsx` convention — no
 * jsdom, no React Testing Library.
 */

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect } from 'vitest';

import { AuthSecretRotationBanner } from './auth-secret-rotation-banner';
import type { AuthSecretRotationBannerConfig } from '../_lib/auth-secret-rotation-banner-config';

const CUTOVER_ISO = '2026-05-21T04:00:00Z';
const validConfig: AuthSecretRotationBannerConfig = {
  cutoverAtUtcMs: Date.parse(CUTOVER_ISO),
  cutoverAtIso: CUTOVER_ISO,
};

describe('AuthSecretRotationBanner', () => {
  it('renders nothing when config is null', () => {
    const html = renderToStaticMarkup(<AuthSecretRotationBanner config={null} />);
    expect(html).toBe('');
  });

  it('renders an aside with role="status" + aria-live="polite" when config is non-null', () => {
    const html = renderToStaticMarkup(<AuthSecretRotationBanner config={validConfig} />);
    expect(html).toMatch(/<aside[^>]*role="status"/);
    expect(html).toMatch(/<aside[^>]*aria-live="polite"/);
  });

  it('renders the cutover timestamp in human-readable UTC format', () => {
    const html = renderToStaticMarkup(<AuthSecretRotationBanner config={validConfig} />);
    expect(html).toContain('2026-05-21 04:00 UTC');
  });

  it('embeds the machine-readable cutover ISO via <time datetime=...>', () => {
    const html = renderToStaticMarkup(<AuthSecretRotationBanner config={validConfig} />);
    expect(html).toMatch(/<time\s+datetime="2026-05-21T04:00:00Z"/i);
  });

  it('mentions the trusted-device + push-challenge reset side effects', () => {
    const html = renderToStaticMarkup(<AuthSecretRotationBanner config={validConfig} />);
    expect(html).toContain('Trusted-device cookies');
    expect(html).toContain('push challenges');
  });

  it('links to support@example.com for questions', () => {
    const html = renderToStaticMarkup(<AuthSecretRotationBanner config={validConfig} />);
    expect(html).toMatch(/<a[^>]*href="mailto:support@example.com"/);
  });

  it('is NOT dismissible (no button, no close control)', () => {
    const html = renderToStaticMarkup(<AuthSecretRotationBanner config={validConfig} />);
    expect(html).not.toMatch(/<button/i);
    expect(html.toLowerCase()).not.toContain('dismiss');
    expect(html.toLowerCase()).not.toContain('close');
  });

  it('carries a stable test-id for downstream automation hooks', () => {
    const html = renderToStaticMarkup(<AuthSecretRotationBanner config={validConfig} />);
    expect(html).toMatch(/data-testid="auth-secret-rotation-banner"/);
  });
});
