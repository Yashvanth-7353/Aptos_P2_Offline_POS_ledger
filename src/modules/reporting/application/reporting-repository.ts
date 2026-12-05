import type { BusinessDayStatus } from '../../business-days/domain/business-day-status.js';
import type {
  AdjustmentReason,
  AdjustmentsQuery,
  DailyTotalsQuery,
} from '../domain/reporting-query.js';

/**
 * Read-side reporting port (T022; `STACK.md` §6.4–§6.5, §7.3).
 *
 * Reporting never writes. Both methods read one consistent snapshot, so a multi-query report can
 * never mix the old projection with the new one for a batch that committed mid-read, and a partially
 * committed batch is invisible until its transaction commits.
 */

export interface CurrencyTotalsView {
  readonly currencyCode: string;
  readonly salesMinor: string;
  readonly returnsMinor: string;
  readonly voidsMinor: string;
  readonly adjustmentsMinor: string;
  readonly netSalesMinor: string;
}

export interface DailyTotalsView {
  readonly storeId: string;
  readonly businessDay: string;
  readonly status: BusinessDayStatus;
  readonly closedAt: string | null;
  /** The active generation, or `null` when a store has never produced a projection row. */
  readonly projectionGeneration: string | null;
  /** Last committed per-store projection sequence; the report's freshness marker. */
  readonly watermark: { readonly partitionSequence: string };
  /** One entry per currency: a report never adds different currencies together. */
  readonly currencies: readonly CurrencyTotalsView[];
}

export interface AdjustmentView {
  readonly postingId: string;
  readonly sourceEventId: string;
  readonly sourceEventType: string;
  readonly reason: AdjustmentReason;
  readonly originalBusinessDay: string;
  readonly postingBusinessDay: string;
  readonly currencyCode: string;
  /** Signed minor units as a decimal string; late sales are positive, late returns/voids negative. */
  readonly signedAmountMinor: string;
  readonly referencePostingId: string | null;
  readonly partitionSequence: string;
  readonly links: {
    readonly sourceEvent: string;
    readonly originalDayTotals: string;
  };
}

export interface AdjustmentsView {
  readonly storeId: string;
  readonly businessDay: string;
  readonly projectionGeneration: string | null;
  readonly watermark: { readonly partitionSequence: string };
  readonly adjustments: readonly AdjustmentView[];
  /** Keyset cursor for the next page, or `null` when this page is the last one. */
  readonly nextCursor: string | null;
}

export interface ReportingRepository {
  getDailyTotals(query: DailyTotalsQuery): Promise<DailyTotalsView>;
  listAdjustments(query: AdjustmentsQuery): Promise<AdjustmentsView>;
}
