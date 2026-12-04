import type { PoolClient } from 'pg';

import { AppError } from '../../../shared/errors/app-error.js';
import { hashPosEvent, type PosEvent } from '../../../shared/events/pos-event.js';
import type { Database } from '../../../shared/db/database.js';
import type {
  AcceptBatchCommand,
  BatchCounts,
  BatchReceipt,
  BatchStatus,
  BatchStatusView,
  EventDependencyView,
  EventEnvelopeView,
  EventInspectionView,
  EventPostingView,
  EventProcessingView,
  IngestionRepository,
} from '../application/ingestion-repository.js';

/**
 * PostgreSQL ingestion adapter.
 *
 * Acceptance is one transaction: the batch row, every new event identity, the immutable event and
 * its initial `RECEIVED` processing state commit together or not at all. Duplicate identities are
 * compared by canonical payload hash; a changed payload is an integrity conflict, never a silent
 * overwrite (`STACK.md` §5.2, §6.1, §9.3).
 */

interface BatchRow {
  readonly batch_id: string;
  readonly terminal_id: string;
  readonly store_id: string;
  readonly status: BatchStatus;
  readonly payload_sha256: string;
  readonly event_count: number;
  readonly client_created_at: Date | null;
  readonly received_at: Date;
  readonly started_at: Date | null;
  readonly completed_at: Date | null;
  readonly attempt_count: number;
  readonly last_error_code: string | null;
}

interface EnvelopeRow {
  readonly event_id: string;
  readonly batch_id: string;
  readonly terminal_id: string;
  readonly store_id: string;
  readonly terminal_sequence: string;
  readonly schema_version: number;
  readonly event_type: string;
  readonly occurred_at: Date;
  readonly received_at: Date;
  readonly currency_code: string | null;
  readonly amount_minor: string | null;
  readonly reference_event_id: string | null;
  readonly customer_id: string | null;
  readonly gift_card_id: string | null;
  readonly payload: unknown;
  readonly payload_sha256: string;
}

interface ProcessingRow {
  readonly status: string;
  readonly reason_code: string | null;
  readonly reason_detail: string | null;
  readonly attempts: number;
  readonly posting_business_day: string | null;
  readonly processed_at: Date | null;
}

interface DependencyRow {
  readonly direction: 'DEPENDS_ON' | 'PREREQUISITE_FOR';
  readonly event_id: string;
  readonly dependency_type: string;
  readonly status: string;
  readonly resolved_at: Date | null;
}

interface PostingRow {
  readonly posting_id: string;
  readonly posting_type: string;
  readonly category: string;
  readonly currency_code: string;
  readonly signed_amount_minor: string;
  readonly original_business_day: string;
  readonly posting_business_day: string;
}

const BATCH_COLUMNS = `batch_id, terminal_id, store_id, status, payload_sha256, event_count,
  client_created_at, received_at, started_at, completed_at, attempt_count, last_error_code`;

const EVENT_INSERT = `INSERT INTO pos_events (
    event_id, terminal_id, store_id, batch_id, terminal_sequence, schema_version, event_type,
    occurred_at, currency_code, amount_minor, reference_event_id, customer_id, gift_card_id,
    payload, payload_sha256
  ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
  ON CONFLICT (event_id) DO NOTHING
  RETURNING event_id`;

export class PostgresIngestionRepository implements IngestionRepository {
  readonly #database: Database;

  constructor(database: Database) {
    this.#database = database;
  }

  async acceptBatch(command: AcceptBatchCommand): Promise<BatchReceipt> {
    try {
      return await this.#database.withTransaction(async (client) =>
        this.#acceptInTransaction(client, command),
      );
    } catch (error) {
      throw translateIntegrityError(error);
    }
  }

  async getBatch(batchId: string, storeId: string): Promise<BatchStatusView | undefined> {
    const batchResult = await this.#database.pool.query<BatchRow>(
      `SELECT ${BATCH_COLUMNS} FROM ingestion_batches WHERE batch_id = $1 AND store_id = $2`,
      [batchId, storeId],
    );
    const batch = batchResult.rows[0];

    if (batch === undefined) {
      return undefined;
    }

    const countsResult = await this.#database.pool.query<{ status: string; count: number }>(
      `SELECT state.status, count(*)::int AS count
         FROM pos_events AS event
         JOIN event_processing_state AS state ON state.event_id = event.event_id
        WHERE event.batch_id = $1
        GROUP BY state.status`,
      [batchId],
    );

    return {
      batchId: batch.batch_id,
      terminalId: batch.terminal_id,
      storeId: batch.store_id,
      status: batch.status,
      payloadSha256: batch.payload_sha256,
      eventCount: batch.event_count,
      clientCreatedAt: toIsoString(batch.client_created_at),
      receivedAt: toIsoString(batch.received_at) ?? '',
      startedAt: toIsoString(batch.started_at),
      completedAt: toIsoString(batch.completed_at),
      attemptCount: batch.attempt_count,
      lastErrorCode: batch.last_error_code,
      counts: toBatchCounts(countsResult.rows),
    };
  }

  async getEvent(eventId: string, storeId: string): Promise<EventInspectionView | undefined> {
    const envelopeResult = await this.#database.pool.query<EnvelopeRow>(
      `SELECT event_id, batch_id, terminal_id, store_id, terminal_sequence::text AS terminal_sequence,
              schema_version, event_type, occurred_at, received_at, currency_code,
              amount_minor::text AS amount_minor, reference_event_id, customer_id, gift_card_id,
              payload, payload_sha256
         FROM pos_events
        WHERE event_id = $1 AND store_id = $2`,
      [eventId, storeId],
    );
    const envelope = envelopeResult.rows[0];

    if (envelope === undefined) {
      return undefined;
    }

    const [processingResult, dependencyResult, postingResult] = await Promise.all([
      this.#database.pool.query<ProcessingRow>(
        `SELECT status, reason_code, reason_detail, attempts,
                posting_business_day::text AS posting_business_day, processed_at
           FROM event_processing_state WHERE event_id = $1`,
        [eventId],
      ),
      this.#database.pool.query<DependencyRow>(
        `SELECT 'DEPENDS_ON' AS direction, prerequisite_event_id::text AS event_id,
                dependency_type, status, resolved_at
           FROM event_dependencies WHERE dependent_event_id = $1
          UNION ALL
         SELECT 'PREREQUISITE_FOR' AS direction, dependent_event_id::text AS event_id,
                dependency_type, status, resolved_at
           FROM event_dependencies WHERE prerequisite_event_id = $1`,
        [eventId],
      ),
      this.#database.pool.query<PostingRow>(
        `SELECT posting_id, posting_type, category, currency_code,
                signed_amount_minor::text AS signed_amount_minor,
                original_business_day::text AS original_business_day,
                posting_business_day::text AS posting_business_day
           FROM financial_postings WHERE source_event_id = $1
          ORDER BY partition_sequence`,
        [eventId],
      ),
    ]);

    return {
      event: toEnvelopeView(envelope),
      processing: toProcessingView(processingResult.rows[0]),
      dependencies: dependencyResult.rows.map(toDependencyView),
      postings: postingResult.rows.map(toPostingView),
    };
  }

  async #acceptInTransaction(
    client: PoolClient,
    command: AcceptBatchCommand,
  ): Promise<BatchReceipt> {
    const inserted = await client.query<{ received_at: Date; status: BatchStatus }>(
      `INSERT INTO ingestion_batches (
         batch_id, terminal_id, store_id, client_created_at, payload_sha256, event_count, status
       ) VALUES ($1, $2, $3, $4, $5, $6, 'ACCEPTED')
       ON CONFLICT (batch_id) DO NOTHING
       RETURNING received_at, status`,
      [
        command.batchId,
        command.terminalId,
        command.storeId,
        command.clientCreatedAt,
        command.payloadSha256,
        command.events.length,
      ],
    );

    const newBatch = inserted.rows[0];

    if (newBatch === undefined) {
      return this.#existingBatchReceipt(client, command);
    }

    let acceptedCount = 0;
    let duplicateCount = 0;

    for (const event of command.events) {
      await assertSequenceAvailable(client, command.terminalId, event);

      const eventResult = await client.query<{ event_id: string }>(EVENT_INSERT, [
        event.eventId,
        command.terminalId,
        command.storeId,
        command.batchId,
        event.terminalSequence,
        event.schemaVersion,
        event.eventType,
        event.occurredAt,
        event.currencyCode,
        event.amountMinor,
        event.referenceEventId,
        event.customerId,
        event.giftCardId,
        JSON.stringify(event.payload),
        hashPosEvent(event),
      ]);

      if ((eventResult.rowCount ?? 0) === 0) {
        await assertDuplicateIdentity(client, command, event);
        duplicateCount += 1;
        continue;
      }

      await client.query(
        `INSERT INTO event_processing_state (event_id, status) VALUES ($1, 'RECEIVED')`,
        [event.eventId],
      );
      acceptedCount += 1;
    }

    return {
      created: true,
      batchId: command.batchId,
      status: newBatch.status,
      receivedAt: toIsoString(newBatch.received_at) ?? '',
      acceptedCount,
      duplicateCount,
    };
  }

  async #existingBatchReceipt(
    client: PoolClient,
    command: AcceptBatchCommand,
  ): Promise<BatchReceipt> {
    const existing = await client.query<BatchRow>(
      `SELECT ${BATCH_COLUMNS} FROM ingestion_batches WHERE batch_id = $1`,
      [command.batchId],
    );
    const batch = existing.rows[0];

    if (batch === undefined) {
      // The conflicting row was invisible: only possible if it was rolled back, in which case the
      // caller can simply retry, but returning success here would claim a durable acceptance.
      throw new AppError('INTERNAL_ERROR', 'The conflicting batch row disappeared');
    }

    if (
      batch.terminal_id !== command.terminalId ||
      batch.store_id !== command.storeId ||
      batch.payload_sha256 !== command.payloadSha256
    ) {
      throw new AppError('BATCH_ID_CONFLICT', 'batchId is already used by a different payload', {
        details: { batchId: command.batchId },
      });
    }

    return {
      created: false,
      batchId: batch.batch_id,
      status: batch.status,
      receivedAt: toIsoString(batch.received_at) ?? '',
      acceptedCount: 0,
      duplicateCount: batch.event_count,
    };
  }
}

/** A terminal sequence is unique per terminal, so reuse under a new event is a protocol violation. */
async function assertSequenceAvailable(
  client: PoolClient,
  terminalId: string,
  event: PosEvent,
): Promise<void> {
  const owner = await client.query<{ event_id: string }>(
    `SELECT event_id FROM pos_events WHERE terminal_id = $1 AND terminal_sequence = $2`,
    [terminalId, event.terminalSequence],
  );
  const row = owner.rows[0];

  if (row !== undefined && row.event_id !== event.eventId) {
    throw new AppError(
      'BUSINESS_RULE_VIOLATION',
      'terminalSequence is already used by another event',
      { details: { terminalSequence: event.terminalSequence } },
    );
  }
}

async function assertDuplicateIdentity(
  client: PoolClient,
  command: AcceptBatchCommand,
  event: PosEvent,
): Promise<void> {
  const existing = await client.query<{
    payload_sha256: string;
    terminal_id: string;
    store_id: string;
  }>(`SELECT payload_sha256, terminal_id, store_id FROM pos_events WHERE event_id = $1`, [
    event.eventId,
  ]);
  const row = existing.rows[0];

  if (row === undefined) {
    throw new AppError('INTERNAL_ERROR', 'The conflicting event row disappeared');
  }

  if (
    row.payload_sha256 !== hashPosEvent(event) ||
    row.terminal_id !== command.terminalId ||
    row.store_id !== command.storeId
  ) {
    throw new AppError(
      'EVENT_ID_PAYLOAD_CONFLICT',
      'eventId is already used by a different payload',
      {
        details: { eventId: event.eventId },
      },
    );
  }
}

function translateIntegrityError(error: unknown): unknown {
  if (!(error instanceof Error) || !isUniqueViolation(error)) {
    return error;
  }

  if (error.constraint?.includes('terminal_sequence') === true) {
    return new AppError(
      'BUSINESS_RULE_VIOLATION',
      'terminalSequence is already used by another event',
    );
  }

  if (error.constraint?.includes('ingestion_batches') === true) {
    return new AppError('BATCH_ID_CONFLICT', 'batchId is already used by a different payload');
  }

  return error;
}

function isUniqueViolation(error: Error): error is Error & { constraint?: string } {
  return Reflect.get(error, 'code') === '23505';
}

function toBatchCounts(rows: readonly { status: string; count: number }[]): BatchCounts {
  const byStatus = new Map(rows.map((row) => [row.status, row.count]));
  const stored = rows.reduce((total, row) => total + row.count, 0);

  return {
    stored,
    applied: byStatus.get('APPLIED') ?? 0,
    pending:
      (byStatus.get('RECEIVED') ?? 0) +
      (byStatus.get('PENDING_DEPENDENCY') ?? 0) +
      (byStatus.get('PENDING_LEASE_RECONCILIATION') ?? 0) +
      (byStatus.get('PROCESSING') ?? 0),
    rejected: byStatus.get('REJECTED') ?? 0,
    quarantined: byStatus.get('QUARANTINED') ?? 0,
  };
}

function toEnvelopeView(row: EnvelopeRow): EventEnvelopeView {
  return {
    eventId: row.event_id,
    batchId: row.batch_id,
    terminalId: row.terminal_id,
    storeId: row.store_id,
    terminalSequence: row.terminal_sequence,
    schemaVersion: row.schema_version,
    eventType: row.event_type,
    occurredAt: toIsoString(row.occurred_at) ?? '',
    receivedAt: toIsoString(row.received_at) ?? '',
    currencyCode: row.currency_code,
    amountMinor: row.amount_minor,
    referenceEventId: row.reference_event_id,
    customerId: row.customer_id,
    giftCardId: row.gift_card_id,
    payload: row.payload,
    payloadSha256: row.payload_sha256,
  };
}

function toProcessingView(row: ProcessingRow | undefined): EventProcessingView | null {
  if (row === undefined) {
    return null;
  }

  return {
    status: row.status,
    reasonCode: row.reason_code,
    reasonDetail: row.reason_detail,
    attempts: row.attempts,
    postingBusinessDay: row.posting_business_day,
    processedAt: toIsoString(row.processed_at),
  };
}

function toDependencyView(row: DependencyRow): EventDependencyView {
  return {
    direction: row.direction,
    eventId: row.event_id,
    dependencyType: row.dependency_type,
    status: row.status,
    resolvedAt: toIsoString(row.resolved_at),
  };
}

function toPostingView(row: PostingRow): EventPostingView {
  return {
    postingId: row.posting_id,
    postingType: row.posting_type,
    category: row.category,
    currencyCode: row.currency_code,
    signedAmountMinor: row.signed_amount_minor,
    originalBusinessDay: row.original_business_day,
    postingBusinessDay: row.posting_business_day,
  };
}

function toIsoString(value: Date | null): string | null {
  return value === null ? null : value.toISOString();
}
