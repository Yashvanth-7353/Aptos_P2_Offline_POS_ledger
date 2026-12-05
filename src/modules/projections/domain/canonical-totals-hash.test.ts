import { describe, expect, it } from 'vitest';

import {
  canonicalTotalsText,
  hashStoreDayTotals,
  type StoreDayTotalsRow,
} from './canonical-totals-hash.js';

const ROWS: readonly StoreDayTotalsRow[] = [
  {
    storeId: 'STORE-A',
    businessDay: '2026-12-02',
    currencyCode: 'USD',
    salesMinor: 1250n,
    returnsMinor: 500n,
    voidsMinor: 0n,
    adjustmentsMinor: -50n,
    netSalesMinor: 700n,
  },
  {
    storeId: 'STORE-A',
    businessDay: '2026-12-01',
    currencyCode: 'USD',
    salesMinor: 999n,
    returnsMinor: 0n,
    voidsMinor: 0n,
    adjustmentsMinor: 0n,
    netSalesMinor: 999n,
  },
  {
    storeId: 'STORE-B',
    businessDay: '2026-12-01',
    currencyCode: 'EUR',
    salesMinor: 0n,
    returnsMinor: 0n,
    voidsMinor: 0n,
    adjustmentsMinor: 25n,
    netSalesMinor: 25n,
  },
];

describe('canonical store-day totals hash', () => {
  it('hashes identical row sets identically regardless of input order', () => {
    const forward = hashStoreDayTotals(ROWS);
    const reversed = hashStoreDayTotals([...ROWS].reverse());
    const shuffled = hashStoreDayTotals([ROWS[1]!, ROWS[2]!, ROWS[0]!]);

    expect(reversed).toEqual(forward);
    expect(shuffled).toEqual(forward);
    expect(forward.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(forward.rowCount).toBe(3);
  });

  it('orders rows by store, business day and currency in the canonical text', () => {
    const lines = canonicalTotalsText(ROWS).split('\n');

    expect(lines[0]).toBe('store_day_totals.v1');
    expect(lines[1]).toBe('rows=3');
    expect(lines.slice(2).map((line) => line.split('|').slice(0, 3).join('|'))).toEqual([
      'STORE-A|2026-12-01|USD',
      'STORE-A|2026-12-02|USD',
      'STORE-B|2026-12-01|EUR',
    ]);
  });

  it('distinguishes zero, null and a different value', () => {
    const base = ROWS[0]!;
    const hashes = new Set([
      hashStoreDayTotals([base]).sha256,
      hashStoreDayTotals([{ ...base, adjustmentsMinor: 0n }]).sha256,
      hashStoreDayTotals([{ ...base, adjustmentsMinor: null }]).sha256,
      hashStoreDayTotals([{ ...base, adjustmentsMinor: -51n }]).sha256,
    ]);

    expect(hashes.size).toBe(4);
  });

  it('changes when a row is added, removed or re-keyed', () => {
    const base = hashStoreDayTotals(ROWS).sha256;

    expect(hashStoreDayTotals(ROWS.slice(1)).sha256).not.toBe(base);
    expect(hashStoreDayTotals([...ROWS, ROWS[0]!]).sha256).not.toBe(base);
    expect(
      hashStoreDayTotals([{ ...ROWS[0]!, currencyCode: 'CAD' }, ...ROWS.slice(1)]).sha256,
    ).not.toBe(base);
  });
});
