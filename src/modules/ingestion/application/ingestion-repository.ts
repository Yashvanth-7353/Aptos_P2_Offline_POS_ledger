import type { PosEvent } from '../../../shared/events/pos-event.js';

/**
 * Ports and read models for ingestion.
 *
 * `acceptBatch` must commit the batch, its event identities, the immutable events and their
 * initial processing state in one transaction, or nothing at all (`STACK.md` §6.1). The query
 * methods are read-only views over committed state.
 */

export const BATCH_STATUSES = [
  'ACCEPTED',
  'PROCESSING',
  'COMPLETED',
  'COMPLETED_WITH_PENDING',
  'FAILED_RETRYABLE',
  'FAILED_FINAL',
  'QUARANTINED',
] as const;

export type BatchStatus = (typeof BATCH_STATUSES)[number];

export interface AcceptBatchCommand {
  readonly batchId: string;
  readonly terminalId: string;
  readonly storeId: string;
  readonly clientCreatedAt: string | null;
  readonly payloadSha256: string;
  readonly events: readonly PosEvent[];
}

export interface BatchReceipt {
  /** `true` when this call committed the batch; `false` for an identical retry. */
  readonly created: boolean;
  readonly batchId: string;
  readonly status: BatchStatus;
  readonly receivedAt: string;
  readonly acceptedCount: number;
  readonly duplicateCount: number;
}

export interface BatchCounts {
  /** Events this batch holds, which can be fewer than `eventCount` when some were duplicates. */
  readonly stored: number;
  readonly applied: number;
  readonly pending: number;
  readonly rejected: number;
  readonly quarantined: number;
}

export interface BatchStatusView {
  readonly batchId: string;
  readonly terminalId: string;
  readonly storeId: string;
  readonly status: BatchStatus;
  readonly payloadSha256: string;
  readonly eventCount: number;
  readonly clientCreatedAt: string | null;
  readonly receivedAt: string;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly attemptCount: number;
  readonly lastErrorCode: string | null;
  readonly counts: BatchCounts;
}

export interface EventEnvelopeView {
  readonly eventId: string;
  readonly batchId: string;
  readonly terminalId: string;
  readonly storeId: string;
  readonly terminalSequence: string;
  readonly schemaVersion: number;
  readonly eventType: string;
  readonly occurredAt: string;
  readonly receivedAt: string;
  readonly currencyCode: string | null;
  readonly amountMinor: string | null;
  readonly referenceEventId: string | null;
  readonly customerId: string | null;
  readonly giftCardId: string | null;
  readonly payload: unknown;
  readonly payloadSha256: string;
}

export interface EventProcessingView {
  readonly status: string;
  readonly reasonCode: string | null;
  readonly reasonDetail: string | null;
  readonly attempts: number;
  readonly postingBusinessDay: string | null;
  readonly processedAt: string | null;
}

export interface EventDependencyView {
  /** `DEPENDS_ON`: this event needs the other one. `PREREQUISITE_FOR`: the other one needs this. */
  readonly direction: 'DEPENDS_ON' | 'PREREQUISITE_FOR';
  readonly eventId: string;
  readonly dependencyType: string;
  readonly status: string;
  readonly resolvedAt: string | null;
}

export interface EventPostingView {
  readonly postingId: string;
  readonly postingType: string;
  readonly category: string;
  readonly currencyCode: string;
  readonly signedAmountMinor: string;
  readonly originalBusinessDay: string;
  readonly postingBusinessDay: string;
}

export interface EventInspectionView {
  readonly event: EventEnvelopeView;
  readonly processing: EventProcessingView | null;
  readonly dependencies: readonly EventDependencyView[];
  readonly postings: readonly EventPostingView[];
}

export interface IngestionRepository {
  /** Commit a batch and its events atomically, or return the state of an identical retry. */
  acceptBatch(command: AcceptBatchCommand): Promise<BatchReceipt>;
  /** Batch state scoped to a store; `undefined` when the batch is unknown or belongs elsewhere. */
  getBatch(batchId: string, storeId: string): Promise<BatchStatusView | undefined>;
  /** Event envelope and processing detail scoped to a store. */
  getEvent(eventId: string, storeId: string): Promise<EventInspectionView | undefined>;
}
