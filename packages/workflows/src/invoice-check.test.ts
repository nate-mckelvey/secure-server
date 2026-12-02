import { describe, expect, it } from 'vitest';

import { checkInvoice, parseInvoiceLines, parseMoneyToCents } from './invoice-check';

describe('parseMoneyToCents', () => {
  it.each([
    ['12.50', 1250],
    ['$1,250', 125000],
    ['7', 700],
    ['0.5', 50],
  ])('%s → %d', (text, cents) => {
    expect(parseMoneyToCents(text)).toBe(cents);
  });

  it.each(['', 'abc', '1.234', '-5', '1e3'])('rejects %j', (text) => {
    expect(parseMoneyToCents(text)).toBeNull();
  });
});

describe('parseInvoiceLines', () => {
  it('parses lines and skips blanks', () => {
    expect(parseInvoiceLines('Widget, 3, 12.50\n\nShipping, 1, $8.99\n')).toEqual({
      ok: true,
      lines: [
        { description: 'Widget', quantity: 3, unitPriceCents: 1250 },
        { description: 'Shipping', quantity: 1, unitPriceCents: 899 },
      ],
    });
  });

  it('keeps commas inside the description', () => {
    expect(parseInvoiceLines('Paint, blue, 2, 10')).toEqual({
      ok: true,
      lines: [{ description: 'Paint, blue', quantity: 2, unitPriceCents: 1000 }],
    });
  });

  it('names the first bad line', () => {
    expect(parseInvoiceLines('Widget, 3, 12.50\nWidget, two, 1')).toEqual({
      ok: false,
      message: 'Line 2 should look like "description, quantity, unit price".',
    });
  });

  it('refuses empty input', () => {
    expect(parseInvoiceLines(' \n ')).toMatchObject({ ok: false });
  });
});

describe('checkInvoice', () => {
  it('rejects fractional cents', () => {
    expect(() =>
      checkInvoice({
        lines: [{ description: 'x', quantity: 1, unitPriceCents: 1.5 }],
        statedTotalCents: 2,
      })
    ).toThrow('lines[0].unitPriceCents must be a whole number');
  });
});
