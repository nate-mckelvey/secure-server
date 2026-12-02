// Root route — the portal has no public marketing site. Signed-out
// visitors go to sign-in; signed-in users land role-appropriately:
// anyone who can see an admin surface on the /admin hub (founder / admin /
// builder, or a member whose department has workflows — they see only
// those), then /chat for roles with chat enabled, and
// /account/security for everyone else (other roles 404 on /admin and, by
// default, on /chat — sending them there would dead-end their first page
// load).

import { redirect } from 'next/navigation';

import { canAccessAdminSection, requireSignedInUser } from '@/lib/auth-helpers';
import { isChatEnabledForRole } from '@/lib/chat/chat-access';

export const dynamic = 'force-dynamic';

export default async function RootPage() {
  const user = await requireSignedInUser('/');
  if (canAccessAdminSection(user)) redirect('/admin');
  redirect(isChatEnabledForRole(user.role) ? '/chat' : '/account/security');
}
