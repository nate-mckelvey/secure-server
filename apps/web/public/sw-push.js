/**
 * apps/web/public/sw-push.js
 *
 * S105 — Service worker for the push notification 2FA surface.
 * S107 — Extended with `kind` discriminator so the same SW handles BOTH:
 *          - 'number_matching'  → sign-in challenges    (S105)
 *          - 'enrollment_test'  → test-push at enrollment (S107)
 *        UNKNOWN-SW-PAYLOAD-KIND-DROP FOOTGUN (S107) — payloads with kinds
 *        outside this switch are DROPPED rather than rendered with a
 *        fallback shape. Future kinds MUST be added to the switch + the SW
 *        MUST be redeployed before the server-side emits them, otherwise
 *        the user sees nothing on push receipt.
 *
 * Handles two lifecycle events:
 *
 *   - 'push' event: receives the AES-128-GCM encrypted payload from the
 *                   push provider, decrypts via the browser's built-in
 *                   Web Push crypto, parses the JSON, and shows a
 *                   notification with up-to-3 action buttons (one per
 *                   choice in the number-matching challenge).
 *
 *   - 'notificationclick' event: fires when the user taps either the
 *                   notification body OR one of the action buttons. The
 *                   tapped button index (or null for the body) is mapped
 *                   to the choice value + POSTed to the verify endpoint
 *                   selected by the payload's `kind` discriminator.
 *
 * Codified SW_SCOPE_NARROWING FOOTGUN — this worker MUST be registered
 * with scope='/account/security/2fa/push/' OR '/auth/2fa/' (whichever
 * surface triggers the registration). Do NOT register at root scope ('/'):
 * over-broad attack surface.
 *
 * Codified NUMBER_MATCHING_SERVER_STORAGE FOOTGUN — the SW POSTs only
 * { tappedNumber, challengeToken, [subscriptionId] } to the verify
 * endpoint. The cookie containing the canonical matchNumber is HTTP-only +
 * path-scoped (/api/auth/push-verify for sign-in, /api/auth/push-test-verify
 * for enrollment-test) and the browser auto-includes it.
 */

/* global self, fetch */

const PUSH_VERIFY_URL = '/api/auth/push-verify';
const PUSH_TEST_VERIFY_URL = '/api/auth/push-test-verify';
const ACCEPTED_KINDS = ['number_matching', 'enrollment_test'];

self.addEventListener('install', () => {
  // Skip waiting so the worker activates on the first install — critical
  // when the user enrolls + immediately expects to receive a test push.
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  if (!event.data) return;
  let payload;
  try {
    payload = event.data.json();
  } catch {
    // Malformed payload — log + bail. The user sees nothing; the next
    // challenge will be attempted.
    return;
  }

  // UNKNOWN-SW-PAYLOAD-KIND-DROP FOOTGUN — drop payloads with unknown
  // discriminator values rather than rendering them as a fallback. This is
  // defensive against future server-side kinds added without redeploying
  // the SW.
  if (!ACCEPTED_KINDS.includes(payload.kind)) {
    return;
  }

  if (!Array.isArray(payload.choices) || payload.choices.length !== 3) {
    return;
  }

  const isEnrollmentTest = payload.kind === 'enrollment_test';

  const title =
    typeof payload.title === 'string'
      ? payload.title
      : isEnrollmentTest
        ? 'Test notification'
        : 'Sign-in attempt';
  const body =
    typeof payload.body === 'string'
      ? payload.body
      : isEnrollmentTest
        ? 'Tap a number to confirm push setup'
        : 'Tap a number to approve';
  const challengeToken = typeof payload.challengeToken === 'string' ? payload.challengeToken : null;
  if (!challengeToken) return;

  const actions = payload.choices.map((n, idx) => ({
    action: `match-${idx}`,
    title: String(n),
  }));

  const notificationOpts = {
    body,
    tag: isEnrollmentTest ? 'push-2fa-enrollment-test' : 'push-2fa-signin',
    requireInteraction: true,
    actions,
    data: {
      kind: payload.kind,
      choices: payload.choices,
      challengeToken,
      // subscriptionId is required on the enrollment-test verify path so
      // the server knows which row to mark confirmed. Sign-in verify
      // doesn't need it (the server scans all of the user's subscriptions).
      subscriptionId:
        typeof payload.subscriptionId === 'number' && Number.isFinite(payload.subscriptionId)
          ? payload.subscriptionId
          : null,
    },
  };

  event.waitUntil(self.registration.showNotification(title, notificationOpts));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data;
  if (!data || !ACCEPTED_KINDS.includes(data.kind)) return;
  if (!Array.isArray(data.choices) || data.choices.length !== 3) return;
  if (typeof data.challengeToken !== 'string') return;

  let tappedNumber = null;
  if (typeof event.action === 'string' && event.action.startsWith('match-')) {
    const idx = Number(event.action.slice('match-'.length));
    if (Number.isInteger(idx) && idx >= 0 && idx < data.choices.length) {
      tappedNumber = data.choices[idx];
    }
  }

  const isEnrollmentTest = data.kind === 'enrollment_test';
  const verifyUrl = isEnrollmentTest ? PUSH_TEST_VERIFY_URL : PUSH_VERIFY_URL;
  const fallbackOpenUrl = isEnrollmentTest ? '/account/security/2fa/push/enroll' : '/auth/2fa';

  if (tappedNumber === null) {
    // User tapped the notification body (not a specific button) — open the
    // surface page so they can choose explicitly. No verify POST.
    event.waitUntil(self.clients.openWindow(fallbackOpenUrl));
    return;
  }

  const verifyBody = isEnrollmentTest
    ? {
        tappedNumber,
        challengeToken: data.challengeToken,
        subscriptionId: data.subscriptionId,
      }
    : {
        tappedNumber,
        challengeToken: data.challengeToken,
      };

  event.waitUntil(
    fetch(verifyUrl, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(verifyBody),
    })
      .then(() => {
        return self.clients.openWindow(fallbackOpenUrl);
      })
      .catch(() => {
        return self.clients.openWindow(fallbackOpenUrl);
      })
  );
});
