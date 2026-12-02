/**
 * /admin/company-account — read-only card for the company this portal
 * serves (its `clients` row). This is a single-company portal, so there
 * is no list, no drilldown and no status actions; suspending or closing
 * the only company would lock everyone out. A second row, should one ever
 * exist, renders as a second card.
 *
 * Auth: requireFounder.
 */

import Link from 'next/link';

import {
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
  Container,
  Heading,
  Stack,
  Text,
} from '@client/ui';
import { asc, clients, db, type Client } from '@client/db';
import { adminScopedQuery } from '@client/shared';

import { requireFounder } from '@/lib/auth-helpers';
import { formatDate } from '@/lib/format/date';

export const dynamic = 'force-dynamic';

export default async function AdminCompanyAccountPage() {
  const founder = await requireFounder('/admin/company-account');
  const companies = await adminScopedQuery('admin.company_account.card', async () =>
    db.select().from(clients).orderBy(asc(clients.id)).limit(5)
  );

  return (
    <Container className="py-8">
      <Stack className="gap-2 mb-6">
        <Text className="text-sm text-muted-foreground">
          Admin · signed in as <span className="font-medium">{founder.email}</span>
        </Text>
        <Heading className="text-2xl font-semibold">Company account</Heading>
        <Text className="text-sm text-muted-foreground">
          The company record behind this portal. Integrations are managed under{' '}
          <Link href="/admin/connections" className="underline">
            Connections
          </Link>{' '}
          and people under{' '}
          <Link href="/admin/users" className="underline">
            Users
          </Link>
          .
        </Text>
      </Stack>

      {companies.length === 0 ? (
        <Card>
          <CardContent className="pt-6">
            <Text variant="muted">No company record exists yet.</Text>
          </CardContent>
        </Card>
      ) : (
        <Stack className="gap-6">
          {companies.map((company) => (
            <CompanyCard key={company.id} company={company} />
          ))}
        </Stack>
      )}
    </Container>
  );
}

function CompanyCard({ company }: { company: Client }) {
  const fields: Array<[string, string]> = [
    ['Status', company.status],
    ['Primary contact', company.primaryContactName ?? '—'],
    ['Primary contact email', company.primaryContactEmail ?? '—'],
    ['Created', formatDate(company.createdAt)],
    ['Updated', formatDate(company.updatedAt)],
  ];
  return (
    <Card>
      <CardHeader>
        <CardTitle>{company.name}</CardTitle>
        <CardDescription>Company #{company.id}</CardDescription>
      </CardHeader>
      <CardContent>
        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-3 text-sm">
          {fields.map(([label, value]) => (
            <div key={label}>
              <dt className="text-xs text-muted-foreground uppercase tracking-wide">{label}</dt>
              <dd className="mt-0.5 break-words">{value}</dd>
            </div>
          ))}
        </dl>
      </CardContent>
    </Card>
  );
}
