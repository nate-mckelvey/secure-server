/**
 * apps/web/app/admin/invoice-check/actions.ts
 *
 * The example workflow's one action: check pasted line items against the
 * printed total. Nothing is stored; the result goes back to the page.
 */

'use server';

import {
  checkInvoice,
  parseInvoiceLines,
  parseMoneyToCents,
  type InvoiceCheckResult,
} from '@client/workflows';

import { requireWorkflowAccess } from '@/lib/auth-helpers';

export type InvoiceCheckActionResult =
  | { ok: true; result: InvoiceCheckResult }
  | { ok: false; message: string };

export async function checkInvoiceAction(
  _prev: InvoiceCheckActionResult | null,
  formData: FormData
): Promise<InvoiceCheckActionResult> {
  await requireWorkflowAccess('/admin/invoice-check');

  const parsed = parseInvoiceLines(String(formData.get('lines') ?? ''));
  if (!parsed.ok) return parsed;
  const statedTotalCents = parseMoneyToCents(String(formData.get('statedTotal') ?? ''));
  if (statedTotalCents === null) {
    return { ok: false, message: 'Enter the invoice total as an amount, e.g. 46.49.' };
  }
  return { ok: true, result: checkInvoice({ lines: parsed.lines, statedTotalCents }) };
}
