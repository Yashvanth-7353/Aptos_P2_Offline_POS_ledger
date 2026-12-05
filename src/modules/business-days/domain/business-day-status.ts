import { AppError } from '../../../shared/errors/app-error.js';
import { hashCanonical } from '../../../shared/hashing/canonical-json.js';

/**
 * Business-day lifecycle and close arithmetic (T021; ADR-010, ADR-011).
 *
 * `business_days` moves `OPEN -> CLOSING -> CLOSED`. Only an `OPEN` day accepts new postings;
 * once a day is `CLOSED` every later effect belongs to a later open day as an adjustment. The
 * totals in a close record are derived from immutable `financial_postings`, never from the
 * projection, so the closed report can be reproduced from facts.
 */

export const BUSINESS_DAY_STATUSES = ['OPEN', 'CLOSING', 'CLOSED'] as const;
export type BusinessDayStatus = (typeof BUSINESS_DAY_STATUSES)[number];

/** Every transition the lifecycle permits; anything else is a bug, not a runtime condition. */
const ALLOWED_TRANSITIONS: Readonly<Record<BusinessDayStatus, readonly BusinessDayStatus[]>> = {
  OPEN: ['OPEN', 'CLOSING'],
  CLOSING: ['CLOSING', 'CLOSED'],
  CLOSED: ['CLOSED'],
};

export function canTransitionBusinessDay(from: BusinessDayStatus, to: BusinessDayStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function assertBusinessDayTransition(from: BusinessDayStatus, to: BusinessDayStatus): void {
  if (!canTransitionBusinessDay(from, to)) {
    throw new AppError(
      'BUSINESS_RULE_VIOLATION',
      `Illegal business-day transition ${from} -> ${to}`,
    );
  }
}

/**
 * Whether a day may receive a new financial effect.
 *
 * `CLOSING` is sealed as well: a close in progress has already decided which effects belong to the
 * day, so a concurrent posting must not slip in behind the totals read.
 */
export function acceptsNewPostings(status: BusinessDayStatus): boolean {
  return status === 'OPEN';
}

export const POSTING_CATEGORIES = ['SALES', 'RETURNS', 'VOIDS', 'ADJUSTMENTS'] as const;
export type PostingCategory = (typeof POSTING_CATEGORIES)[number];

export interface PostingAmountRow {
  readonly currencyCode: string;
  readonly category: PostingCategory;
  readonly signedAmountMinor: bigint;
}

export interface BusinessDayTotals {
  readonly currencyCode: string;
  readonly salesMinor: bigint;
  readonly returnsMinor: bigint;
  readonly voidsMinor: bigint;
  readonly adjustmentsMinor: bigint;
  readonly netSalesMinor: bigint;
}

export interface SerialisedBusinessDayTotals {
  readonly currencyCode: string;
  readonly salesMinor: string;
  readonly returnsMinor: string;
  readonly voidsMinor: string;
  readonly adjustmentsMinor: string;
  readonly netSalesMinor: string;
}

interface MutableBucket {
  sales: bigint;
  returns: bigint;
  voids: bigint;
  adjustments: bigint;
}

/**
 * Fold posting amounts into the documented buckets (`STACK.md` §5.4).
 *
 * `SALES` postings are positive magnitudes, `RETURNS` and `VOIDS` are stored negative, and
 * `ADJUSTMENTS` are already signed (a late sale positive, a late return or void negative). Currencies
 * are never mixed: one bucket per currency code.
 */
export function summarisePostings(rows: readonly PostingAmountRow[]): BusinessDayTotals[] {
  const buckets = new Map<string, MutableBucket>();

  for (const row of rows) {
    const bucket = buckets.get(row.currencyCode) ?? {
      sales: 0n,
      returns: 0n,
      voids: 0n,
      adjustments: 0n,
    };

    switch (row.category) {
      case 'SALES':
        bucket.sales += row.signedAmountMinor;
        break;
      case 'RETURNS':
        bucket.returns -= row.signedAmountMinor;
        break;
      case 'VOIDS':
        bucket.voids -= row.signedAmountMinor;
        break;
      case 'ADJUSTMENTS':
        bucket.adjustments += row.signedAmountMinor;
        break;
    }

    buckets.set(row.currencyCode, bucket);
  }

  return [...buckets.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([currencyCode, bucket]) => ({
      currencyCode,
      salesMinor: bucket.sales,
      returnsMinor: bucket.returns,
      voidsMinor: bucket.voids,
      adjustmentsMinor: bucket.adjustments,
      netSalesMinor: bucket.sales - bucket.returns - bucket.voids + bucket.adjustments,
    }));
}

/** Convert bigint totals into the decimal strings a JSONB snapshot and an API may hold. */
export function serialiseTotals(
  totals: readonly BusinessDayTotals[],
): SerialisedBusinessDayTotals[] {
  return totals.map((total) => ({
    currencyCode: total.currencyCode,
    salesMinor: total.salesMinor.toString(),
    returnsMinor: total.returnsMinor.toString(),
    voidsMinor: total.voidsMinor.toString(),
    adjustmentsMinor: total.adjustmentsMinor.toString(),
    netSalesMinor: total.netSalesMinor.toString(),
  }));
}

export interface BusinessDayCloseSnapshot {
  readonly storeId: string;
  readonly businessDay: string;
  readonly timezone: string;
  readonly businessDayCutoff: string;
  readonly startsAt: string;
  readonly closesAt: string;
  readonly totals: readonly SerialisedBusinessDayTotals[];
  readonly unresolvedDependencies: {
    readonly count: number;
    readonly eventIds: readonly string[];
  };
  readonly undrainedBatches: number;
}

/**
 * SHA-256 of the canonical close snapshot.
 *
 * Written once with the close record and stored on `business_days.close_hash`. Volatile metadata
 * (close time, duration, ids) is deliberately absent: two closes of the same facts must hash the
 * same, which is what makes a later rebuild verifiable.
 */
export function closeSnapshotHash(snapshot: BusinessDayCloseSnapshot): string {
  return hashCanonical(snapshot);
}
