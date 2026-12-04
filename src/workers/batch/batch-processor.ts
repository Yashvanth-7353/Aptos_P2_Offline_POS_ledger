import type { PoolClient } from 'pg';

/**
 * The batch-processing port (`STACK.md` §2.1, ADR-013).
 *
 * The worker owns the batch lifecycle: claiming, the transaction boundary and the final batch
 * status. A processor owns the business effect of one batch and runs inside the worker's
 * transaction, so its writes and the batch status commit or roll back together.
 *
 * The business processor (sales, returns, voids, postings, projections) arrives with T019.
 */

export interface ClaimedEvent {
  readonly eventId: string;
  readonly eventType: string;
  readonly occurredAt: string;
  readonly currencyCode: string | null;
  readonly amountMinor: string | null;
  readonly referenceEventId: string | null;
  readonly customerId: string | null;
  readonly giftCardId: string | null;
  readonly payload: unknown;
}

export interface ClaimedBatch {
  readonly batchId: string;
  readonly terminalId: string;
  readonly storeId: string;
  readonly eventCount: number;
  /** Attempts started, including this one. */
  readonly attemptCount: number;
  readonly events: readonly ClaimedEvent[];
}

export const SETTLED_EVENT_STATUSES = [
  'APPLIED',
  'REJECTED',
  'QUARANTINED',
  'PENDING_DEPENDENCY',
  'PENDING_LEASE_RECONCILIATION',
] as const;

export type SettledEventStatus = (typeof SETTLED_EVENT_STATUSES)[number];

export interface EventStateUpdate {
  readonly eventId: string;
  readonly status: SettledEventStatus;
  readonly reasonCode?: string;
  readonly postingBusinessDay?: string;
}

export interface BatchProcessingResult {
  /**
   * Event states to persist. Events the processor does not mention keep their current state, so a
   * batch with unmentioned `RECEIVED` events completes as `COMPLETED_WITH_PENDING`.
   */
  readonly eventUpdates: readonly EventStateUpdate[];
}

export interface BatchProcessor {
  /**
   * Apply the batch's business effect using `client` — the worker's transaction. Throwing rolls the
   * claim and every effect back; the worker then records the failed attempt separately.
   */
  process(batch: ClaimedBatch, client: PoolClient): Promise<BatchProcessingResult>;
}

/** A failure that retrying cannot fix; the worker records `FAILED_FINAL` immediately. */
export class PermanentProcessingFailure extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'PermanentProcessingFailure';
    this.code = code;
  }
}
