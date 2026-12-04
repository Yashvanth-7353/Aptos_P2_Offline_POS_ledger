import { randomUUID } from 'node:crypto';

import type { OutboxBatchCandidate, OutboxEvent, OutboxPort } from '../application/outbox-port.js';
import type { LocalDatabase } from './local-database.js';

/**
 * Outbox queries for the terminal-local store.
 *
 * A batch is formed once and its `batch_id` is persisted on every member row before the first send,
 * so a lost response or a restart re-sends exactly the same batch instead of a new grouping of the
 * same events. Selection and assignment happen in one immediate transaction.
 */

interface RawRow {
  readonly event_id: string;
  readonly event_json: string;
  readonly payload_sha256: string;
  readonly attempt_count: bigint | number;
  readonly batch_id: string | null;
  readonly terminal_id: string;
  readonly store_id: string;
}

const OUTBOX_COLUMNS = `
  t.event_id AS event_id,
  t.event_json AS event_json,
  t.payload_sha256 AS payload_sha256,
  o.attempt_count AS attempt_count,
  o.batch_id AS batch_id,
  t.terminal_id AS terminal_id,
  t.store_id AS store_id
`;

const SELECT_FIRST_PENDING_SQL = `
  SELECT ${OUTBOX_COLUMNS}
  FROM event_outbox o
  JOIN local_transactions t ON t.event_id = o.event_id
  WHERE o.status = 'PENDING'
    AND (o.next_attempt_at IS NULL OR julianday(o.next_attempt_at) <= julianday(?))
  ORDER BY t.created_at, t.rowid
  LIMIT 1
`;

function selectBatchRowsSql(condition: string): string {
  return `
    SELECT ${OUTBOX_COLUMNS}
    FROM event_outbox o
    JOIN local_transactions t ON t.event_id = o.event_id
    WHERE o.status = 'PENDING'
      AND ${condition}
    ORDER BY t.created_at, t.rowid
    LIMIT ?
  `;
}

// `event_id` exists on both tables, so every selected column is qualified by its table alias.
const SELECT_BY_BATCH_SQL = selectBatchRowsSql('o.batch_id = ?');
const SELECT_UNBATCHED_FOR_TERMINAL_SQL = selectBatchRowsSql(
  'o.batch_id IS NULL AND t.terminal_id = ? AND t.store_id = ?',
);
const ASSIGN_BATCH_SQL = `
  UPDATE event_outbox SET batch_id = ? WHERE event_id = ? AND batch_id IS NULL
`;
const TRIM_BATCH_SQL = `
  UPDATE event_outbox SET batch_id = NULL WHERE batch_id = ? AND event_id = ?
`;
const COUNT_PENDING_SQL = `
  SELECT COUNT(*) AS total FROM event_outbox WHERE status = 'PENDING'
`;
const ACKNOWLEDGE_SQL = `
  UPDATE event_outbox
  SET status = 'ACKNOWLEDGED', acknowledged_at = ?
  WHERE status = 'PENDING' AND batch_id = ?
`;
const RECORD_FAILURE_SQL = `
  UPDATE event_outbox
  SET attempt_count = attempt_count + 1, last_error_code = ?, next_attempt_at = ?
  WHERE status = 'PENDING' AND batch_id = ?
`;

export class LocalOutboxRepository implements OutboxPort {
  readonly #database: LocalDatabase;

  constructor(database: LocalDatabase) {
    this.#database = database;
  }

  /** The earliest sendable batch, assigning a new batch ID to its members on first selection. */
  findNextBatch(maxEvents: number): OutboxBatchCandidate | undefined {
    const now = this.#database.now.toISOString();

    return this.#database.runInTransaction(() => {
      const first = this.#database.connection.prepare(SELECT_FIRST_PENDING_SQL).get(now) as
        RawRow | undefined;

      if (first === undefined) {
        return undefined;
      }

      if (first.batch_id !== null) {
        const rows = this.#database.connection
          .prepare(SELECT_BY_BATCH_SQL)
          .all(first.batch_id, maxEvents) as RawRow[];

        return toBatch(first.batch_id, rows);
      }

      const batchId = randomUUID();
      const rows = this.#database.connection
        .prepare(SELECT_UNBATCHED_FOR_TERMINAL_SQL)
        .all(first.terminal_id, first.store_id, maxEvents) as RawRow[];

      const assign = this.#database.connection.prepare(ASSIGN_BATCH_SQL);
      for (const row of rows) {
        assign.run(batchId, row.event_id);
      }

      return toBatch(batchId, rows);
    });
  }

  /** Return excluded members to the unbatched pool so the sent batch keeps a stable membership. */
  trimBatch(batchId: string, excludedEventIds: readonly string[]): void {
    const statement = this.#database.connection.prepare(TRIM_BATCH_SQL);

    this.#database.runInTransaction(() => {
      for (const eventId of excludedEventIds) {
        statement.run(batchId, eventId);
      }
    });
  }

  /** Mark a batch acknowledged. Only call this after the transport confirmed durable acceptance. */
  markAcknowledged(batchId: string, acknowledgedAt: string): void {
    this.#database.connection.prepare(ACKNOWLEDGE_SQL).run(acknowledgedAt, batchId);
  }

  /** Keep a failed batch pending and schedule its next attempt. */
  recordAttemptFailure(batchId: string, errorCode: string, nextAttemptAt: string): void {
    this.#database.connection.prepare(RECORD_FAILURE_SQL).run(errorCode, nextAttemptAt, batchId);
  }

  countPending(): number {
    const row = this.#database.connection.prepare(COUNT_PENDING_SQL).get() as {
      total: bigint | number;
    };

    return Number(row.total);
  }
}

function toBatch(batchId: string, rows: readonly RawRow[]): OutboxBatchCandidate {
  const first = rows[0];

  if (first === undefined) {
    throw new Error('A selected batch must contain at least one event');
  }

  return {
    batchId,
    terminalId: first.terminal_id,
    storeId: first.store_id,
    rows: rows.map((row): OutboxEvent => ({
      eventId: row.event_id,
      eventJson: row.event_json,
      payloadSha256: row.payload_sha256,
      attemptCount: Number(row.attempt_count),
    })),
  };
}
