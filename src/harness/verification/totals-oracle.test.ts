import { describe, expect, it } from 'vitest';

import { expectedSaleTotals } from './totals-oracle.js';

/**
 * The oracle must be independently testable: these expectations are hand-computed, not taken from
 * the production projection.
 */
describe('expectedSaleTotals', () => {
  it('sums sales per store, business day and currency', () => {
    const totals = expectedSaleTotals(
      [
        {
          storeId: 'STORE-1',
          occurredAt: '2026-12-04T14:58:00Z',
          currencyCode: 'USD',
          amountMinor: '1250',
        },
        {
          storeId: 'STORE-1',
          occurredAt: '2026-12-04T15:30:00Z',
          currencyCode: 'USD',
          amountMinor: '750',
        },
        {
          storeId: 'STORE-1',
          occurredAt: '2026-12-04T16:00:00Z',
          currencyCode: 'EUR',
          amountMinor: '300',
        },
      ],
      'America/New_York',
    );

    expect(totals).toEqual([
      {
        storeId: 'STORE-1',
        businessDay: '2026-12-04',
        currencyCode: 'EUR',
        salesMinor: '300',
        netSalesMinor: '300',
      },
      {
        storeId: 'STORE-1',
        businessDay: '2026-12-04',
        currencyCode: 'USD',
        salesMinor: '2000',
        netSalesMinor: '2000',
      },
    ]);
  });

  it('uses the store-local 02:00 boundary', () => {
    const totals = expectedSaleTotals(
      [
        {
          storeId: 'STORE-1',
          occurredAt: '2026-12-04T06:59:00Z',
          currencyCode: 'USD',
          amountMinor: '100',
        },
        {
          storeId: 'STORE-1',
          occurredAt: '2026-12-04T07:00:00Z',
          currencyCode: 'USD',
          amountMinor: '200',
        },
      ],
      'America/New_York',
    );

    expect(totals.map((row) => [row.businessDay, row.salesMinor])).toEqual([
      ['2026-12-03', '100'],
      ['2026-12-04', '200'],
    ]);
  });

  it('keeps stores apart even in the same day and currency', () => {
    const totals = expectedSaleTotals(
      [
        {
          storeId: 'STORE-2',
          occurredAt: '2026-12-04T14:00:00Z',
          currencyCode: 'USD',
          amountMinor: '500',
        },
        {
          storeId: 'STORE-1',
          occurredAt: '2026-12-04T14:00:00Z',
          currencyCode: 'USD',
          amountMinor: '700',
        },
      ],
      'America/New_York',
    );

    expect(totals.map((row) => [row.storeId, row.salesMinor])).toEqual([
      ['STORE-1', '700'],
      ['STORE-2', '500'],
    ]);
  });
});
