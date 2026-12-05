import { sha256Hex } from '../../../shared/hashing/canonical-json.js';

/**
 * Canonical hash of store-day totals (T027; `STACK.md` §5.4, §5.8).
 *
 * The hash is over a canonical text encoding, not over whatever order the database returned:
 *
 *   store_day_totals.v1
 *   rows=<row count>
 *   <store_id>|<business_day>|<currency>|<sales>|<returns>|<voids>|<adjustments>|<net>
 *   ...
 *
 * Rows are sorted by `store_id`, `business_day` and `currency_code` using UTF-16 code units, so two
 * equal row sets always hash identically. Money is a decimal integer in minor units: `0` is `0`,
 * a null is `\N`, and there is no thousands separator or padding. Only the total columns are
 * included; generation IDs, timestamps and other bookkeeping never affect the hash.
 */

export const STORE_DAY_TOTALS_HASH_VERSION = 'store_day_totals.v1';

export interface StoreDayTotalsRow {
  readonly storeId: string;
  readonly businessDay: string;
  readonly currencyCode: string;
  readonly salesMinor: bigint | null;
  readonly returnsMinor: bigint | null;
  readonly voidsMinor: bigint | null;
  readonly adjustmentsMinor: bigint | null;
  readonly netSalesMinor: bigint | null;
}

export interface CanonicalTotalsHash {
  readonly rowCount: number;
  readonly sha256: string;
}

export function canonicalTotalsText(rows: readonly StoreDayTotalsRow[]): string {
  const ordered = [...rows].sort(compareRows);
  const lines = ordered.map((row) =>
    [
      row.storeId,
      row.businessDay,
      row.currencyCode,
      encodeMinor(row.salesMinor),
      encodeMinor(row.returnsMinor),
      encodeMinor(row.voidsMinor),
      encodeMinor(row.adjustmentsMinor),
      encodeMinor(row.netSalesMinor),
    ].join('|'),
  );

  return [`${STORE_DAY_TOTALS_HASH_VERSION}`, `rows=${rows.length}`, ...lines].join('\n');
}

export function hashStoreDayTotals(rows: readonly StoreDayTotalsRow[]): CanonicalTotalsHash {
  return {
    rowCount: rows.length,
    sha256: sha256Hex(canonicalTotalsText(rows)),
  };
}

function encodeMinor(value: bigint | null): string {
  return value === null ? '\\N' : value.toString();
}

function compareRows(left: StoreDayTotalsRow, right: StoreDayTotalsRow): number {
  return (
    compareText(left.storeId, right.storeId) ||
    compareText(left.businessDay, right.businessDay) ||
    compareText(left.currencyCode, right.currencyCode)
  );
}

function compareText(left: string, right: string): number {
  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
}
