/**
 * /admin — admin index landing (S163 Path CN).
 *
 * Lists every /admin/<resource> tile grouped by functional category.
 * Closes the founder-UX gap: pre-S163 there was no master list of the
 * admin subdirectories, so navigating the admin surface required either
 * memorizing URL paths or `ls apps/web/app/admin/`.
 *
 * Auth: requireAdminSectionUser() — anyone who can see at least one admin
 * surface. Tiles are filtered per surface by lib/access-model.ts
 * (canSeeAdminSurface): founder / admin / builder see every workflow and the
 * data streams, members see only their department's workflows, and the
 * rest stays founder-only. Each destination surface enforces its own gate
 * independently (requireWorkflowAccess / requireDataStreamAccess /
 * requireFounder), so the index filter is navigation UX, not the security
 * boundary. Everyone else gets notFound() (the canonical 404 leak defense).
 *
 * NO mutations. NO DB read other than the gate's user lookup.
 *
 * Static surface inventory at ADMIN_SURFACES — every new /admin/<resource>
 * top-level dir MUST add an entry here so the founder can discover it. The
 * Wave 2.3 test asserts entry-count >= 15 (one per current top-level admin
 * subdirectory). Refactors that rename / merge / delete a subdirectory MUST
 * update this registry in lockstep.
 */

import { canSeeAdminSurface } from '@/lib/access-model';
import { isAdminSurfaceLive } from '@/lib/ai-surfaces';
import { requireAdminSectionUser } from '@/lib/auth-helpers';

import { AdminTile } from './_components/AdminTile';
import { Container, Heading, Stack, Text } from '@client/ui';
import {
  ADMIN_SURFACE_CATEGORIES,
  ADMIN_SURFACES,
  type AdminSurfaceCategory,
} from './_lib/admin-surfaces';

export const dynamic = 'force-dynamic';

export default async function AdminIndexPage() {
  const user = await requireAdminSectionUser('/admin');

  const visibleSurfaces = ADMIN_SURFACES.filter(
    (s) => canSeeAdminSurface(user, s.href) && isAdminSurfaceLive(s.href)
  );
  const visibleCategories = ADMIN_SURFACE_CATEGORIES.filter((c) =>
    visibleSurfaces.some((s) => s.category === c.key)
  );

  const surfacesByCategory = new Map<AdminSurfaceCategory, typeof ADMIN_SURFACES>();
  for (const category of visibleCategories) {
    surfacesByCategory.set(
      category.key,
      visibleSurfaces.filter((s) => s.category === category.key)
    );
  }

  const visibleSurfaceCount = visibleCategories.reduce(
    (n, category) => n + (surfacesByCategory.get(category.key)?.length ?? 0),
    0
  );

  return (
    <Container className="py-8">
      <Stack gap={2} className="mb-8">
        <Text className="text-sm text-muted-foreground">
          Admin · signed in as <span className="font-medium">{user.email}</span>
        </Text>
        <Heading className="text-2xl font-semibold">Admin index</Heading>
        <Text className="text-sm text-muted-foreground">
          {user.role === 'founder'
            ? `Every admin surface, grouped by what it's for. ${visibleSurfaceCount} surfaces total.`
            : `Tools available to your account. ${visibleSurfaceCount} surfaces.`}
        </Text>
      </Stack>

      <Stack gap={8}>
        {visibleCategories.map((category) => {
          const surfaces = surfacesByCategory.get(category.key) ?? [];
          if (surfaces.length === 0) return null;
          return (
            <section key={category.key}>
              <Stack gap={1} className="mb-4">
                <Heading level={2} size={4}>
                  {category.label}
                </Heading>
                <Text className="text-sm text-muted-foreground">{category.description}</Text>
              </Stack>
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {surfaces.map((surface) => (
                  <AdminTile key={surface.href} surface={surface} />
                ))}
              </div>
            </section>
          );
        })}
      </Stack>
    </Container>
  );
}
