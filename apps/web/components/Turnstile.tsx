/**
 * Cloudflare Turnstile widget — minimal vanilla wrapper (P0-13).
 *
 * Loads the Turnstile script once per page, renders an explicit widget into
 * a ref'd div, and forwards the verification token to onVerify.
 *
 * Will be moved to packages/ui when the design system task ships
 * (currently lives in apps/web/components/ as the only consumer).
 *
 * Env vars consumed:
 *   NEXT_PUBLIC_TURNSTILE_SITE_KEY — public site key (safe to expose)
 *
 * Server-side companion: apps/web/app/api/turnstile/verify/route.ts
 */

'use client';

import { useEffect, useRef } from 'react';

declare global {
  interface Window {
    turnstile?: {
      render: (container: HTMLElement, options: Record<string, unknown>) => string;
      reset: (widgetId?: string) => void;
      remove: (widgetId: string) => void;
    };
  }
}

interface TurnstileProps {
  onVerify: (token: string) => void;
  onError?: (code: string) => void;
  onExpire?: () => void;
  action?: string;
  theme?: 'light' | 'dark' | 'auto';
  className?: string;
}

const SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
let scriptPromise: Promise<void> | null = null;

function loadScript(): Promise<void> {
  if (typeof window === 'undefined') return Promise.reject(new Error('SSR'));
  if (window.turnstile) return Promise.resolve();
  if (scriptPromise) return scriptPromise;

  scriptPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = SCRIPT_SRC;
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => {
      scriptPromise = null;
      reject(new Error('Failed to load Turnstile script'));
    };
    document.head.appendChild(script);
  });
  return scriptPromise;
}

export function Turnstile(props: TurnstileProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const widgetIdRef = useRef<string | null>(null);
  // Hold a stable ref to the latest props so the mount effect runs only once
  // even if the parent recreates callback closures on every render.
  const propsRef = useRef(props);
  propsRef.current = props;

  useEffect(() => {
    const sitekey = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
    if (!sitekey) {
      // Pre-keys mode — render nothing. Logged once for dev visibility.
      console.warn('[Turnstile] NEXT_PUBLIC_TURNSTILE_SITE_KEY not set; widget disabled');
      return;
    }
    const container = containerRef.current;
    if (!container) return;

    let cancelled = false;
    loadScript()
      .then(() => {
        if (cancelled || !container || !window.turnstile) return;
        widgetIdRef.current = window.turnstile.render(container, {
          sitekey,
          callback: (token: string) => propsRef.current.onVerify(token),
          'error-callback': (code: string) => propsRef.current.onError?.(code),
          'expired-callback': () => propsRef.current.onExpire?.(),
          action: propsRef.current.action,
          theme: propsRef.current.theme ?? 'auto',
        });
      })
      .catch((err: Error) => {
        if (!cancelled) propsRef.current.onError?.(err.message);
      });

    return () => {
      cancelled = true;
      const id = widgetIdRef.current;
      if (id && window.turnstile) {
        try {
          window.turnstile.remove(id);
        } catch {
          // widget already gone
        }
        widgetIdRef.current = null;
      }
    };
    // Empty deps intentional — propsRef captures the latest callbacks.
  }, []);

  return <div ref={containerRef} className={props.className} />;
}
