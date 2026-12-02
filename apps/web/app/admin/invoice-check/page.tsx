/**
 * /admin/invoice-check — the example workflow package
 * (packages/workflows/definitions/invoice-check). To add a workflow of your
 * own, copy this page, the package folder, and its entries in
 * lib/access-model.ts and app/admin/_lib/admin-surfaces.ts.
 */

import { Container, Heading, Stack, Text } from '@client/ui';

import { requireWorkflowAccess } from '@/lib/auth-helpers';
import { WorkflowFeedbackBox } from '@/components/workflow-feedback-box';

import { InvoiceCheckForm } from './_components/invoice-check-form';

export const dynamic = 'force-dynamic';

const PAGE_PATH = '/admin/invoice-check';

export default async function InvoiceCheckPage() {
  await requireWorkflowAccess(PAGE_PATH);

  return (
    <Container className="py-8">
      <Stack className="gap-6">
        <div>
          <Heading level={1}>Invoice total check</Heading>
          <Text className="text-sm text-muted-foreground">
            Paste an invoice&apos;s line items and its printed total. The check adds up quantity ×
            unit price and tells you whether the total is right. Nothing is saved.
          </Text>
        </div>
        <InvoiceCheckForm />
        <WorkflowFeedbackBox surface={PAGE_PATH} pagePath={PAGE_PATH} />
      </Stack>
    </Container>
  );
}
