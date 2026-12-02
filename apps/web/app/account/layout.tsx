/**
 * apps/web/app/account/layout.tsx
 *
 * Chrome for every /account/* page (the self-service security tree).
 * Renders the SHARED PortalHeader, same as /chat, /usage and /admin.
 *
 * Before this existed, /account had NO header at all — a user who clicked
 * "Account" landed on a page with no way back except the browser button.
 *
 * Gating is unchanged and still per-page: each account page calls
 * requireSignedInUser itself (several also sit behind a token-bearing
 * /confirm step). The lookup here only decides whether the Admin link
 * renders.
 */

import type { ReactNode } from 'react';

import { canAccessAdminSection, requireSignedInUser } from '@/lib/auth-helpers';
import { PortalHeader } from '@/components/portal-header';
import { isChatEnabledForRole } from '@/lib/chat/chat-access';

export default async function AccountLayout({ children }: { children: ReactNode }) {
  const user = await requireSignedInUser('/account/security');

  return (
    <div className="min-h-screen bg-white">
      <PortalHeader
        canAccessAdmin={canAccessAdminSection(user)}
        canUseChat={isChatEnabledForRole(user.role)}
        current="account"
      />
      <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6">{children}</main>
    </div>
  );
}
