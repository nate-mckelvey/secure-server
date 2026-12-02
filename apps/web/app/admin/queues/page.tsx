/**
 * /admin/queues — the background-job queues apps/worker consumes.
 *
 * Two tabs over one surface:
 *   - live (default): current BullMQ depth per queue + the latest failed
 *     jobs, with Pause/Resume, Clear failed and per-job Retry.
 *   - dead-letters (?tab=dead-letters): the audit_log history of jobs that
 *     exhausted their retries. Survives Redis restarts and "Clear failed".
 *
 * Auth: requireDataStreamAccess (founder / admin / builder); the callback
 * path keeps the tab and filters.
 */

import Link from 'next/link';
import type { ReactNode } from 'react';

import { Container, Heading, Stack, Text } from '@client/ui';

import { requireDataStreamAccess } from '@/lib/auth-helpers';
import { pickString } from '@/lib/admin/_lib/search-param-helpers';
import { DeadLetters } from './_components/dead-letters';
import { LiveQueues } from './_components/live-queues';
import { deadLettersHref } from './_lib/dead-letters-query';
import { parseSearchParams } from './_lib/parse-search-params';

export const dynamic = 'force-dynamic';

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function AdminQueuesPage({ searchParams }: PageProps) {
  const sp = await searchParams;
  const tab = pickString(sp.tab) === 'dead-letters' ? 'dead-letters' : 'live';
  const filters = tab === 'dead-letters' ? parseSearchParams(sp) : null;

  const viewer = await requireDataStreamAccess(
    filters ? deadLettersHref(filters) : '/admin/queues'
  );

  return (
    <Container className="py-8">
      <Stack className="gap-2 mb-6">
        <Text className="text-sm text-muted-foreground">
          Admin · signed in as <span className="font-medium">{viewer.email}</span>
        </Text>
        <Heading className="text-2xl font-semibold">Queues</Heading>
        <Text className="text-sm text-muted-foreground">
          The background jobs the worker runs. Live shows what is in Redis right now; dead letters
          is the permanent record of jobs that ran out of retries.
        </Text>
      </Stack>

      <nav className="flex gap-2 mb-6 text-sm" aria-label="Queue views">
        <TabLink href="/admin/queues" active={tab === 'live'}>
          Live
        </TabLink>
        <TabLink href="/admin/queues?tab=dead-letters" active={tab === 'dead-letters'}>
          Dead letters
        </TabLink>
      </nav>

      {filters ? <DeadLetters filters={filters} /> : <LiveQueues />}
    </Container>
  );
}

function TabLink({
  href,
  active,
  children,
}: {
  href: string;
  active: boolean;
  children: ReactNode;
}) {
  return (
    <Link
      href={href}
      aria-current={active ? 'page' : undefined}
      className={
        active
          ? 'px-3 py-1.5 rounded bg-primary text-primary-foreground font-medium'
          : 'px-3 py-1.5 rounded border font-medium hover:bg-muted'
      }
    >
      {children}
    </Link>
  );
}
