/**
 * apps/web/components/portal-header.tsx
 *
 * THE signed-in header. Every authenticated surface renders this exact
 * component — /chat, /usage, /account, and /admin — so the navigation set
 * never changes as the user moves between them.
 *
 * It did not always work that way: /admin carried its own hardcoded header
 * (no Usage link), /account had no header at all, and only /chat + /usage
 * shared this one. Links appearing and vanishing between pages is what that
 * looked like to a user. If you add a signed-in surface, give it a layout
 * that renders THIS component; do not fork a second header.
 *
 * Pure presentational. The caller resolves the user (per-request DB role
 * lookup — the JWT deliberately does not carry role, see lib/auth-helpers)
 * and passes `canAccessAdmin`. That prop is deliberately a capability, not a
 * role name: this chassis grants /admin to founders, and a client fork may
 * grant it to more roles without having to change this component.
 *
 * `canUseChat` follows the same capability rule: the Orchestrator link only
 * renders for roles with chat enabled in client.config.json
 * (lib/chat/chat-access.ts). The /chat gate itself is requireChatUser.
 *
 * `current` marks the section you are in. Its item is plain text only on the
 * section's landing page and a link everywhere deeper in it (see
 * PortalHeaderLink), so the header never offers a no-op link but always
 * offers the way back up.
 */

import Link from 'next/link';

import { PortalHeaderLink as HeaderLink } from './portal-header-link';

export type PortalSection = 'chat' | 'usage' | 'account' | 'admin';

/** [CLIENT] Brand shown at the left of the header. */
const PORTAL_BRAND = 'Client Portal';

export function PortalHeader({
  canAccessAdmin,
  canUseChat,
  current,
}: {
  canAccessAdmin: boolean;
  canUseChat: boolean;
  current?: PortalSection;
}) {
  const homeHref = canAccessAdmin && current === 'admin' ? '/admin' : canUseChat ? '/chat' : '/';
  return (
    <header className="border-b border-gray-200 bg-white">
      <div className="mx-auto flex max-w-7xl items-center justify-between px-4 py-3 sm:px-6">
        <Link href={homeHref} className="text-lg font-semibold text-gray-900">
          {PORTAL_BRAND}
        </Link>
        <nav className="flex items-center gap-4 text-sm text-gray-600">
          {canAccessAdmin && (
            <HeaderLink href="/admin" label="Admin" inSection={current === 'admin'} emphasize />
          )}
          {canUseChat && (
            <HeaderLink href="/chat" label="Orchestrator" inSection={current === 'chat'} />
          )}
          <HeaderLink href="/usage" label="Usage" inSection={current === 'usage'} />
          <HeaderLink href="/account/security" label="Account" inSection={current === 'account'} />
          <Link href="/api/auth/signout" className="hover:text-gray-900">
            Sign out
          </Link>
        </nav>
      </div>
    </header>
  );
}
