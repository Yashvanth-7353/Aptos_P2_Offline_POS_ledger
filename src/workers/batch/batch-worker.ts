import type { Logger } from 'pino';
import type { PoolClient } from 'pg';

import type { Database } from '../../shared/db/database.js';
import { isAppError } from '../../shared/errors/app-error.js';
import {
  PermanentProcessingFailure,
  type BatchProcessor,
  type ClaimedEvent,
  type EventStateUpdate,
} from './batch-processor.js';

/**
 * Database-backed batch worker (`STACK.md` §2.1, ADR-013).
 *
 * One iteration is one transaction: claim a batch with `FOR UPDATE SKIP LOCKED`, load its events,
 * run the processor, persist the event states and the final batch status. Any failure rolls the
 * whole unit back, so a batch never leaves partial effects; the failed attempt is then recorded in
 * a separate transaction so another worker can retry it.
 */

export const DEFAULT_MAX_ATTEMPTS = 5;
export const DEFAULT_POLL_INTERVAL_MS = 1_000;
export const DEFAULT_CONCURRENCY = 1;

export interface BatchWorkerOptions {
  readonly database: Database;
  readonly processor: BatchProcessor;
  readonly logger: Logger;
  /** Attempts allowed before a retryable failure becomes `FAILED_FINAL`. */
  readonly maxAttempts?: number;
  /** Idle wait between polls; also the upper bound on shutdown latency while idle. */
  readonly pollIntervalMs?: number;
  /** Injected sleep, so shutdown tests do not wait a real second. */
  readonly sleep?: (milliseconds: number) => Promise<void>;
}

/**
 * Narrows which batch a worker may claim.
 *
 * The business-day close uses this to drain one store's backlog in receipt order and to *wait* for a
 * batch another worker already claimed instead of skipping it (`STACK.md` §7.4).
 */
export interface BatchClaimOptions {
  readonly storeId?: string;
  /** Only batches durably received before this instant (a business day's cutoff). */
  readonly receivedBefore?: Date;
  /**
   * `skip` (the default) is `FOR UPDATE SKIP LOCKED`: never wait behind another claim.
   * `wait` is `FOR UPDATE`: block until an in-flight claim settles, so its outcome is known.
   */
  readonly lockMode?: 'skip' | 'wait';
}

export type WorkOutcome =
  | { readonly kind: 'IDLE' }
  | {
      readonly kind: 'COMPLETED';
      readonly batchId: string;
      readonly status: 'COMPLETED' | 'COMPLETED_WITH_PENDING';
      readonly applied: number;
      readonly pending: number;
    }
  | {
      readonly kind: 'RETRY_SCHEDULED';
      readonly batchId: string;
      readonly errorCode: string;
      readonly attempts: number;
    }
  | {
      readonly kind: 'FAILED_FINAL';
      readonly batchId: string;
      readonly errorCode: string;
      readonly attempts: number;
    };

interface ClaimedBatchRow {
  readonly batch_id: string;
  readonly terminal_id: string;
  readonly store_id: string;
  readonly event_count: number;
  readonly attempt_count: number;
}

interface EventRow {
  readonly event_id: string;
  readonly event_type: string;
  readonly occurred_at: Date;
  readonly currency_code: string | null;
  readonly amount_minor: string | null;
  readonly reference_event_id: string | null;
  readonly customer_id: string | null;
  readonly gift_card_id: string | null;
  readonly payload: unknown;
}

interface FailureRow {
  readonly status: 'FAILED_RETRYABLE' | 'FAILED_FINAL';
  readonly attempt_count: number;
}

/** Carries a processor failure out of the transaction so its effects are rolled back first. */
class ProcessingAborted extends Error {
  readonly batch: ClaimedBatchRow;
  readonly reason: unknown;

  constructor(batch: ClaimedBatchRow, reason: unknown) {
    super('batch processing failed');
    this.name = 'ProcessingAborted';
    this.batch = batch;
    this.reason = reason;
  }
}

const PENDING_STATUSES = [
  'RECEIVED',
  'PENDING_DEPENDENCY',
  'PENDING_LEASE_RECONCILIATION',
  'PROCESSING',
] as const;

export class BatchWorker {
  readonly #database: Database;
  readonly #processor: BatchProcessor;
  readonly #logger: Logger;
  readonly #maxAttempts: number;
  readonly #pollIntervalMs: number;
  readonly #sleep: (milliseconds: number) => Promise<void>;
  #stopping = false;
  #runs: Promise<void>[] = [];

  constructor(options: BatchWorkerOptions) {
    this.#database = options.database;
    this.#processor = options.processor;
    this.#logger = options.logger;
    this.#maxAttempts = assertPositive(options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS, 'maxAttempts');
    this.#pollIntervalMs = assertNonNegative(
      options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      'pollIntervalMs',
    );
    this.#sleep =
      options.sleep ??
      ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  }

  /** True after {@link stop} has been called; no new batch is claimed. */
  get stopping(): boolean {
    return this.#stopping;
  }

  /**
   * Claim and process at most one batch.
   *
   * Returns `IDLE` when nothing is claimable. A claim is never held while idle: the row lock lives
   * only inside the transaction that processes the batch.
   */
  async processNextBatch(options: BatchClaimOptions = {}): Promise<WorkOutcome> {
    try {
      return await this.#database.withTransaction(async (client) => {
        const batch = await claimBatch(client, options);

        if (batch === undefined) {
          return { kind: 'IDLE' };
        }

        const events = await loadEvents(client, batch.batch_id);

        try {
          const result = await this.#processor.process(
            {
              batchId: batch.batch_id,
              terminalId: batch.terminal_id,
              storeId: batch.store_id,
              eventCount: batch.event_count,
              attemptCount: batch.attempt_count,
              events,
            },
            client,
          );

          await applyEventUpdates(client, batch.batch_id, events, result.eventUpdates);
        } catch (error) {
          throw new ProcessingAborted(batch, error);
        }

        const settled = await finalizeBatch(client, batch.batch_id);

        this.#logger.info(
          {
            batchId: batch.batch_id,
            status: settled.status,
            applied: settled.applied,
            pending: settled.pending,
            attemptCount: batch.attempt_count,
          },
          'batch processed',
        );

        return {
          kind: 'COMPLETED',
          batchId: batch.batch_id,
          status: settled.status,
          applied: settled.applied,
          pending: settled.pending,
        };
      });
    } catch (error) {
      if (!(error instanceof ProcessingAborted)) {
        throw error;
      }

      return this.#recordFailure(error.batch, error.reason);
    }
  }

  /**
   * Poll until {@link stop}. Several loops provide bounded in-process concurrency; every claim is
   * still serialized by the database, so two loops or two processes never get the same batch.
   */
  async run(options: { readonly concurrency?: number } = {}): Promise<void> {
    if (this.#runs.length > 0) {
      throw new Error('the worker is already running');
    }

    const concurrency = assertPositive(options.concurrency ?? DEFAULT_CONCURRENCY, 'concurrency');
    this.#runs = Array.from({ length: concurrency }, () => this.#pollLoop());

    try {
      await Promise.all(this.#runs);
    } finally {
      this.#runs = [];
    }
  }

  /** Stop claiming new work and wait for the in-flight batch to finish. Idempotent. */
  async stop(): Promise<void> {
    this.#stopping = true;
    await Promise.all(this.#runs);
  }

  async #pollLoop(): Promise<void> {
    while (!this.#stopping) {
      try {
        const outcome = await this.processNextBatch();

        if (outcome.kind === 'IDLE') {
          await this.#sleep(this.#pollIntervalMs);
        }
      } catch (error) {
        // A database outage must not kill the process: the claim was rolled back, so the batch is
        // still claimable, and the loop retries after the poll interval.
        this.#logger.error({ err: error }, 'batch worker iteration failed');
        await this.#sleep(this.#pollIntervalMs);
      }
    }
  }

  async #recordFailure(batch: ClaimedBatchRow, reason: unknown): Promise<WorkOutcome> {
    const errorCode =
      reason instanceof PermanentProcessingFailure
        ? reason.code
        : isAppError(reason)
          ? reason.code
          : 'INTERNAL_ERROR';
    const permanent = reason instanceof PermanentProcessingFailure;
    const failure = await this.#database.withTransaction(async (client) => {
      const result = await client.query<FailureRow>(
        `UPDATE ingestion_batches
            SET attempt_count = attempt_count + 1,
                started_at = clock_timestamp(),
                status = CASE
                  WHEN $2::boolean OR attempt_count + 1 >= $3 THEN 'FAILED_FINAL'
                  ELSE 'FAILED_RETRYABLE'
                END,
                last_error_code = $4
          WHERE batch_id = $1 AND status IN ('ACCEPTED', 'FAILED_RETRYABLE')
          RETURNING status, attempt_count`,
        [batch.batch_id, permanent, this.#maxAttempts, errorCode],
      );

      return result.rows[0];
    });

    if (failure === undefined) {
      // Another worker claimed the batch before the failure could be recorded; it now owns it.
      return { kind: 'IDLE' };
    }

    this.#logger.warn(
      {
        batchId: batch.batch_id,
        errorCode,
        attempts: failure.attempt_count,
        status: failure.status,
        err: reason,
      },
      'batch processing failed',
    );

    return failure.status === 'FAILED_FINAL'
      ? {
          kind: 'FAILED_FINAL',
          batchId: batch.batch_id,
          errorCode,
          attempts: failure.attempt_count,
        }
      : {
          kind: 'RETRY_SCHEDULED',
          batchId: batch.batch_id,
          errorCode,
          attempts: failure.attempt_count,
        };
  }
}

async function claimBatch(
  client: PoolClient,
  options: BatchClaimOptions,
): Promise<ClaimedBatchRow | undefined> {
  // The lock clause is a fixed fragment, never user input. `wait` is what lets a day close know the
  // outcome of a batch another worker is already processing.
  const lockClause = options.lockMode === 'wait' ? 'FOR UPDATE' : 'FOR UPDATE SKIP LOCKED';
  const result = await client.query<ClaimedBatchRow>(
    `WITH candidate AS (
       SELECT batch_id
         FROM ingestion_batches
        WHERE status IN ('ACCEPTED', 'FAILED_RETRYABLE')
          AND ($1::text IS NULL OR store_id = $1)
          AND ($2::timestamptz IS NULL OR received_at < $2)
        ORDER BY received_at, batch_id
          ${lockClause}
        LIMIT 1
     )
     UPDATE ingestion_batches AS batch
        SET status = 'PROCESSING',
            attempt_count = batch.attempt_count + 1,
            started_at = clock_timestamp(),
            last_error_code = NULL
       FROM candidate
      WHERE batch.batch_id = candidate.batch_id
      RETURNING batch.batch_id, batch.terminal_id, batch.store_id,
                batch.event_count, batch.attempt_count`,
    [options.storeId ?? null, options.receivedBefore ?? null],
  );

  return result.rows[0];
}

async function loadEvents(client: PoolClient, batchId: string): Promise<ClaimedEvent[]> {
  const result = await client.query<EventRow>(
    `SELECT event_id, event_type, occurred_at, currency_code,
            amount_minor::text AS amount_minor, reference_event_id, customer_id,
            gift_card_id, payload
       FROM pos_events
      WHERE batch_id = $1
      ORDER BY terminal_sequence`,
    [batchId],
  );

  return result.rows.map((row) => ({
    eventId: row.event_id,
    eventType: row.event_type,
    occurredAt: row.occurred_at.toISOString(),
    currencyCode: row.currency_code,
    amountMinor: row.amount_minor,
    referenceEventId: row.reference_event_id,
    customerId: row.customer_id,
    giftCardId: row.gift_card_id,
    payload: row.payload,
  }));
}

async function applyEventUpdates(
  client: PoolClient,
  batchId: string,
  events: readonly ClaimedEvent[],
  updates: readonly EventStateUpdate[],
): Promise<void> {
  const batchEventIds = new Set(events.map((event) => event.eventId));
  const seen = new Set<string>();

  for (const update of updates) {
    if (!batchEventIds.has(update.eventId)) {
      throw new Error(`Event ${update.eventId} is not part of batch ${batchId}`);
    }

    if (seen.has(update.eventId)) {
      throw new Error(`Event ${update.eventId} was updated twice in batch ${batchId}`);
    }

    seen.add(update.eventId);

    await client.query(
      `UPDATE event_processing_state
          SET status = $2,
              reason_code = $3,
              posting_business_day = $4,
              attempts = attempts + 1,
              updated_at = clock_timestamp(),
              processed_at = CASE
                WHEN $2 IN ('APPLIED', 'REJECTED', 'QUARANTINED') THEN clock_timestamp()
                ELSE processed_at
              END
        WHERE event_id = $1`,
      [update.eventId, update.status, update.reasonCode ?? null, update.postingBusinessDay ?? null],
    );
  }
}

async function finalizeBatch(
  client: PoolClient,
  batchId: string,
): Promise<{ status: 'COMPLETED' | 'COMPLETED_WITH_PENDING'; applied: number; pending: number }> {
  const counts = await client.query<{ applied: number; pending: number }>(
    `SELECT count(*) FILTER (WHERE state.status = 'APPLIED')::int AS applied,
            count(*) FILTER (WHERE state.status = ANY($2::text[]))::int AS pending
       FROM pos_events AS event
       JOIN event_processing_state AS state ON state.event_id = event.event_id
      WHERE event.batch_id = $1`,
    [batchId, [...PENDING_STATUSES]],
  );

  const applied = counts.rows[0]?.applied ?? 0;
  const pending = counts.rows[0]?.pending ?? 0;
  const status = pending > 0 ? 'COMPLETED_WITH_PENDING' : 'COMPLETED';

  await client.query(
    `UPDATE ingestion_batches
        SET status = $2, completed_at = clock_timestamp(), last_error_code = NULL
      WHERE batch_id = $1`,
    [batchId, status],
  );

  return { status, applied, pending };
}

function assertPositive(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }

  return value;
}

function assertNonNegative(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer`);
  }

  return value;
}
