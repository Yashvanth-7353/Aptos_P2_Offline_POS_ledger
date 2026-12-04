import type { SerialisedBusinessDayTotals } from '../domain/business-day-status.js';

/**
 * The close use-case port (T021).
 *
 * The HTTP or scheduled adapter depends on this interface, not on the SQL. `closeInTransaction`
 * accepts a caller-owned transaction so a future admin endpoint can close a day atomically with
 * another write; the scheduled worker uses `close`, which owns its own bounded transaction.
 */

export interface CloseBusinessDayRequest {
  readonly storeId: string;
  readonly businessDay: string;
  /** Close instant; also the accepted-batch watermark. Defaults to the wall clock. */
  readonly now?: Date;
}

export interface BusinessDayCloseOutcome {
  readonly storeId: string;
  readonly businessDay: string;
  readonly closeId: string;
  readonly totalsSha256: string;
  readonly alreadyClosed: boolean;
  readonly unresolvedDependencyCount: number;
  readonly undrainedBatchCount: number;
  readonly totals: readonly SerialisedBusinessDayTotals[];
  readonly closedAt: Date;
}

export interface DueBusinessDay {
  readonly storeId: string;
  readonly businessDay: string;
}

export type BacklogDrainOutcome = 'PROCESSED' | 'IDLE';

/**
 * Process the store's accepted backlog, oldest first, before a day is sealed (ADR-022).
 *
 * `wait` semantics are part of the contract: a batch another worker is already processing must be
 * waited for, not skipped, or its events would silently become adjustments.
 */
export interface BusinessDayBacklogDrainer {
  processNextBacklogBatch(input: {
    readonly storeId: string;
    readonly receivedBefore: Date;
  }): Promise<BacklogDrainOutcome>;
}

export interface BusinessDayCloser {
  /** Close one day in its own transaction. Repeating the close returns the stored record. */
  close(request: CloseBusinessDayRequest): Promise<BusinessDayCloseOutcome>;

  /** Open days whose window has already ended, oldest first. */
  listDue(now: Date, limit: number): Promise<DueBusinessDay[]>;
}
