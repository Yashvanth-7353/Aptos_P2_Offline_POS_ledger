import { businessDayOf, DEFAULT_BUSINESS_DAY_CUTOFF } from '../../shared/time/business-day.js';

/**
 * Independent store-day totals oracle (`STACK.md` §9.2).
 *
 * It computes expected totals directly from the scenario's sale inputs — time zone, cutoff and
 * integer amounts — without importing the projection repository or the posting SQL. If both the
 * production projection and this oracle share a bug in the same helper, the comparison would prove
 * nothing; keeping the accumulation here deliberately duplicates the arithmetic.
 */

export interface OracleSale {
  readonly storeId: string;
  readonly occurredAt: string;
  readonly currencyCode: string;
  readonly amountMinor: string;
}

export interface OracleTotals {
  readonly storeId: string;
  readonly businessDay: string;
  readonly currencyCode: string;
  readonly salesMinor: string;
  readonly netSalesMinor: string;
}

export function expectedSaleTotals(
  sales: readonly OracleSale[],
  timeZone: string,
  cutoff: string = DEFAULT_BUSINESS_DAY_CUTOFF,
): OracleTotals[] {
  const totals = new Map<string, { sales: bigint }>();

  for (const sale of sales) {
    const businessDay = businessDayOf(new Date(sale.occurredAt), timeZone, cutoff);
    const key = `${sale.storeId}\u0000${businessDay}\u0000${sale.currencyCode}`;
    const bucket = totals.get(key) ?? { sales: 0n };
    bucket.sales += BigInt(sale.amountMinor);
    totals.set(key, bucket);
  }

  return [...totals.entries()]
    .map(([key, bucket]) => {
      const [storeId, businessDay, currencyCode] = key.split('\u0000');

      if (storeId === undefined || businessDay === undefined || currencyCode === undefined) {
        throw new Error(`Malformed oracle key: ${key}`);
      }

      return {
        storeId,
        businessDay,
        currencyCode,
        salesMinor: bucket.sales.toString(),
        netSalesMinor: bucket.sales.toString(),
      };
    })
    .sort((left, right) =>
      `${left.storeId}${left.businessDay}${left.currencyCode}`.localeCompare(
        `${right.storeId}${right.businessDay}${right.currencyCode}`,
      ),
    );
}
