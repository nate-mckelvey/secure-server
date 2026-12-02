/**
 * packages/workflows/src/invoice-check.ts
 *
 * Evaluator for the invoice-check example package: does an invoice's
 * stated total equal the sum of its line items? Money is integer cents
 * throughout, so every comparison is exact.
 *
 * The same function backs the /admin/invoice-check page and the frozen
 * cases, so what a person sees and what the release gate checks never drift.
 */

export interface InvoiceLine {
  description: string;
  quantity: number;
  unitPriceCents: number;
}

export interface InvoiceCheckInput {
  lines: InvoiceLine[];
  statedTotalCents: number;
}

export interface InvoiceCheckResult {
  lineCount: number;
  computedTotalCents: number;
  statedTotalCents: number;
  differenceCents: number;
  matches: boolean;
}

function assertWholeNumber(value: unknown, label: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new Error(`${label} must be a whole number`);
  }
}

export function checkInvoice(input: InvoiceCheckInput): InvoiceCheckResult {
  if (!Array.isArray(input?.lines)) {
    throw new Error('invoice-check input needs lines[] and statedTotalCents');
  }
  assertWholeNumber(input.statedTotalCents, 'statedTotalCents');
  let computed = 0;
  input.lines.forEach((line, i) => {
    assertWholeNumber(line.quantity, `lines[${i}].quantity`);
    assertWholeNumber(line.unitPriceCents, `lines[${i}].unitPriceCents`);
    computed += line.quantity * line.unitPriceCents;
  });
  return {
    lineCount: input.lines.length,
    computedTotalCents: computed,
    statedTotalCents: input.statedTotalCents,
    differenceCents: input.statedTotalCents - computed,
    matches: input.statedTotalCents === computed,
  };
}

export function evaluateInvoiceCheckCase(raw: unknown): Record<string, unknown> {
  return { ...checkInvoice(raw as InvoiceCheckInput) };
}

/** "12.50" / "$1,250" / "7" → whole cents. Null when not a money amount. */
export function parseMoneyToCents(text: string): number | null {
  const cleaned = text.trim().replace(/^\$/, '').replace(/,/g, '');
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(cleaned);
  if (!m) return null;
  const cents = Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
  return Number.isSafeInteger(cents) ? cents : null;
}

/**
 * Pasted lines "description, quantity, unit price" → invoice lines. Blank
 * lines are skipped; any other line that does not parse is reported by its
 * 1-based line number rather than guessed at. Commas inside the description
 * are kept: quantity and price are always the last two fields.
 */
export function parseInvoiceLines(
  text: string
): { ok: true; lines: InvoiceLine[] } | { ok: false; message: string } {
  const lines: InvoiceLine[] = [];
  const rows = text.split(/\r?\n/);
  for (let i = 0; i < rows.length; i++) {
    const row = (rows[i] ?? '').trim();
    if (row === '') continue;
    const parts = row.split(',').map((p) => p.trim());
    const description = parts.slice(0, -2).join(', ');
    const quantity = parts.length >= 3 ? Number(parts[parts.length - 2]) : NaN;
    const unitPriceCents = parseMoneyToCents(parts[parts.length - 1] ?? '');
    if (
      !description ||
      !Number.isSafeInteger(quantity) ||
      quantity < 0 ||
      unitPriceCents === null
    ) {
      return {
        ok: false,
        message: `Line ${i + 1} should look like "description, quantity, unit price".`,
      };
    }
    lines.push({ description, quantity, unitPriceCents });
  }
  if (lines.length === 0) return { ok: false, message: 'Paste at least one line item.' };
  return { ok: true, lines };
}
