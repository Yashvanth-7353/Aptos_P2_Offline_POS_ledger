/**
 * The outbox port.
 *
 * The upload use case depends on this interface, not on the SQLite repository, so the application
 * layer stays free of `better-sqlite3` (see `src/README.md`).
 */

export interface OutboxEvent {
  readonly eventId: string;
  readonly eventJson: string;
  readonly payloadSha256: string;
  readonly attemptCount: number;
}

export interface OutboxBatchCandidate {
  readonly batchId: string;
  readonly terminalId: string;
  readonly storeId: string;
  readonly rows: readonly OutboxEvent[];
}

export interface OutboxPort {
  /** Earliest sendable batch, with a batch ID assigned to its members on first selection. */
  findNextBatch(maxEvents: number): OutboxBatchCandidate | undefined;
  /** Return excluded members to the unbatched pool so the sent batch keeps a stable membership. */
  trimBatch(batchId: string, excludedEventIds: readonly string[]): void;
  /** Only after the transport confirmed durable acceptance. */
  markAcknowledged(batchId: string, acknowledgedAt: string): void;
  recordAttemptFailure(batchId: string, errorCode: string, nextAttemptAt: string): void;
  countPending(): number;
}
