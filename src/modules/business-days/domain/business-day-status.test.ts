import { describe, expect, it } from 'vitest';

import { AppError } from '../../../shared/errors/app-error.js';
import {
  acceptsNewPostings,
  assertBusinessDayTransition,
  canTransitionBusinessDay,
  closeSnapshotHash,
  serialiseTotals,
  summarisePostings,
  type BusinessDayCloseSnapshot,
  type BusinessDayStatus,
  type PostingAmountRow,
} from './business-day-status.js';

/**
 * Unit tests for the business-day lifecycle and close arithmetic (T021).
 *
 * The state machine and the totals folding are pure, so they are tested without a database; the
 * locking and transaction behaviour is proven separately against real PostgreSQL.
 */

describe('business-day lifecycle', () => {
  it('permits OPEN -> CLOSING -> CLOSED and keeps a closed day closed', () => {
    expect(canTransitionBusinessDay('OPEN', 'CLOSING')).toBe(true);
    expect(canTransitionBusinessDay('CLOSING', 'CLOSED')).toBe(true);
    expect(canTransitionBusinessDay('CLOSED', 'CLOSED')).toBe(true);
  });

  it('refuses every transition out of CLOSED and skips CLOSING from OPEN', () => {
    expect(canTransitionBusinessDay('CLOSED', 'OPEN')).toBe(false);
    expect(canTransitionBusinessDay('CLOSED', 'CLOSING')).toBe(false);
    expect(canTransitionBusinessDay('OPEN', 'CLOSED')).toBe(false);
    expect(canTransitionBusinessDay('CLOSING', 'OPEN')).toBe(false);
  });

  it('rejects an illegal transition with the stable business-rule code', () => {
    expect(() => assertBusinessDayTransition('CLOSED', 'OPEN')).toThrow(AppError);

    try {
      assertBusinessDayTransition('CLOSED', 'CLOSING');
      expect.unreachable('an illegal transition must throw');
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).code).toBe('BUSINESS_RULE_VIOLATION');
    }
  });

  it('accepts new postings only while the day is OPEN', () => {
    const statuses: BusinessDayStatus[] = ['OPEN', 'CLOSING', 'CLOSED'];

    expect(statuses.map((status) => [status, acceptsNewPostings(status)])).toEqual([
      ['OPEN', true],
      ['CLOSING', false],
      ['CLOSED', false],
    ]);
  });
});

describe('summarisePostings', () => {
  function row(
    category: PostingAmountRow['category'],
    signedAmountMinor: string,
    currencyCode = 'USD',
  ): PostingAmountRow {
    return { currencyCode, category, signedAmountMinor: BigInt(signedAmountMinor) };
  }

  it('puts each category in its bucket and derives net sales', () => {
    const totals = summarisePostings([
      row('SALES', '1250'),
      row('RETURNS', '-500'),
      row('VOIDS', '-250'),
      row('ADJUSTMENTS', '450'),
      row('ADJUSTMENTS', '-100'),
    ]);

    expect(totals).toEqual([
      {
        currencyCode: 'USD',
        salesMinor: 1250n,
        returnsMinor: 500n,
        voidsMinor: 250n,
        adjustmentsMinor: 350n,
        netSalesMinor: 850n,
      },
    ]);
  });

  it('never mixes currencies', () => {
    const totals = summarisePostings([
      row('SALES', '1000', 'USD'),
      row('SALES', '2000', 'EUR'),
      row('ADJUSTMENTS', '450', 'EUR'),
    ]);

    expect(totals).toEqual([
      {
        currencyCode: 'EUR',
        salesMinor: 2000n,
        returnsMinor: 0n,
        voidsMinor: 0n,
        adjustmentsMinor: 450n,
        netSalesMinor: 2450n,
      },
      {
        currencyCode: 'USD',
        salesMinor: 1000n,
        returnsMinor: 0n,
        voidsMinor: 0n,
        adjustmentsMinor: 0n,
        netSalesMinor: 1000n,
      },
    ]);
  });

  it('returns no bucket when nothing was posted', () => {
    expect(summarisePostings([])).toEqual([]);
  });

  it('serialises bigint totals as decimal strings', () => {
    expect(
      serialiseTotals([
        {
          currencyCode: 'USD',
          salesMinor: 9_007n,
          returnsMinor: 0n,
          voidsMinor: 0n,
          adjustmentsMinor: -1n,
          netSalesMinor: 9_006n,
        },
      ]),
    ).toEqual([
      {
        currencyCode: 'USD',
        salesMinor: '9007',
        returnsMinor: '0',
        voidsMinor: '0',
        adjustmentsMinor: '-1',
        netSalesMinor: '9006',
      },
    ]);
  });
});

describe('closeSnapshotHash', () => {
  function snapshot(overrides: Partial<BusinessDayCloseSnapshot> = {}): BusinessDayCloseSnapshot {
    return {
      storeId: 'STORE-12',
      businessDay: '2026-12-04',
      timezone: 'America/New_York',
      businessDayCutoff: '02:00',
      startsAt: '2026-12-04T07:00:00.000Z',
      closesAt: '2026-12-05T07:00:00.000Z',
      totals: [
        {
          currencyCode: 'USD',
          salesMinor: '1250',
          returnsMinor: '0',
          voidsMinor: '0',
          adjustmentsMinor: '450',
          netSalesMinor: '1700',
        },
      ],
      unresolvedDependencies: { count: 0, eventIds: [] },
      undrainedBatches: 0,
      ...overrides,
    };
  }

  it('hashes the same facts identically regardless of object key order', () => {
    const first = snapshot();
    const second = {
      undrainedBatches: 0,
      unresolvedDependencies: { eventIds: [], count: 0 },
      totals: first.totals,
      closesAt: first.closesAt,
      startsAt: first.startsAt,
      businessDayCutoff: first.businessDayCutoff,
      timezone: first.timezone,
      businessDay: first.businessDay,
      storeId: first.storeId,
    };

    expect(closeSnapshotHash(first)).toBe(closeSnapshotHash(second));
    expect(closeSnapshotHash(first)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('changes when a total, an unresolved dependency or the batch count changes', () => {
    const base = closeSnapshotHash(snapshot());

    expect(closeSnapshotHash(snapshot({ undrainedBatches: 1 }))).not.toBe(base);
    expect(
      closeSnapshotHash(snapshot({ unresolvedDependencies: { count: 1, eventIds: ['event-1'] } })),
    ).not.toBe(base);
    expect(
      closeSnapshotHash(
        snapshot({
          totals: [
            {
              currencyCode: 'USD',
              salesMinor: '1251',
              returnsMinor: '0',
              voidsMinor: '0',
              adjustmentsMinor: '450',
              netSalesMinor: '1701',
            },
          ],
        }),
      ),
    ).not.toBe(base);
  });
});
