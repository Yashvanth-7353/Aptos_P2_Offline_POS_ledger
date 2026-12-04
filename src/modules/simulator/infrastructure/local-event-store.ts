import { AppError } from '../../../shared/errors/app-error.js';
import { hashPosEvent, parsePosEvent, type PosEvent } from '../../../shared/events/pos-event.js';
import { canonicalJson } from '../../../shared/hashing/canonical-json.js';
import type { LocalDatabase } from './local-database.js';

/**
 * Durable local event creation.
 *
 * The terminal writes the local transaction and its outbox row in one immediate SQLite transaction.
 * The per-terminal sequence is allocated inside that transaction, so a failed write cannot consume a
 * sequence, and the outbox row cannot exist without the transaction it uploads (`ADR-004`).
 */

/** Omit that distributes over the `PosEvent` union instead of collapsing it. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/**
 * A locally created event: the full envelope except `terminalSequence`, which the local store
 * allocates transactionally, plus the terminal and store the event belongs to.
 */
export type LocalEventDraft = DistributiveOmit<PosEvent, 'terminalSequence'> & {
  readonly terminalId: string;
  readonly storeId: string;
};

export interface LocalEventRecord {
  readonly event: PosEvent;
  readonly payloadSha256: string;
  readonly outboxStatus: 'PENDING';
  readonly createdAt: string;
}

interface ExistingTransaction {
  readonly terminalSequence: bigint;
  readonly payloadSha256: string;
  readonly createdAt: string;
}

interface SequenceRow {
  readonly last_sequence: bigint | number;
}

const FIND_TRANSACTION_SQL = `
  SELECT terminal_sequence, payload_sha256, created_at
  FROM local_transactions
  WHERE event_id = ?
`;

const ALLOCATE_SEQUENCE_SQL = `
  INSERT INTO terminal_sequence (terminal_id, last_sequence) VALUES (?, 1)
  ON CONFLICT (terminal_id) DO UPDATE SET last_sequence = last_sequence + 1
  RETURNING last_sequence
`;

const INSERT_TRANSACTION_SQL = `
  INSERT INTO local_transactions (
    event_id, terminal_id, store_id, terminal_sequence, event_type, occurred_at,
    event_json, payload_sha256, created_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

const INSERT_OUTBOX_SQL = `
  INSERT INTO event_outbox (event_id, status, attempt_count, created_at)
  VALUES (?, 'PENDING', 0, ?)
`;

export class LocalEventStore {
  readonly #database: LocalDatabase;

  constructor(database: LocalDatabase) {
    this.#database = database;
  }

  /**
   * Persist a locally created event and its PENDING outbox row.
   *
   * A retry with the same `eventId` and the same content returns the original record and consumes
   * no new sequence. The same `eventId` with different content is an integrity conflict, not a retry
   * (`ADR-006`); the transaction is rolled back and nothing is overwritten.
   */
  recordEvent(draft: LocalEventDraft): LocalEventRecord {
    const { terminalId, storeId, ...eventDraft } = draft;

    return this.#database.runInTransaction(() => {
      const existing = this.#findTransaction(eventDraft.eventId);

      if (existing !== undefined) {
        return this.#rebuildExisting(eventDraft, existing);
      }

      const sequence = this.#allocateSequence(terminalId);
      // Validation runs after allocation but still inside the transaction, so a rejected payload
      // rolls the sequence back instead of leaving a hole in the terminal's sequence.
      const event = parsePosEvent({ ...eventDraft, terminalSequence: sequence.toString() });
      const payloadSha256 = hashPosEvent(event);
      const createdAt = this.#database.now.toISOString();
      const eventJson = canonicalJson(event);

      this.#database.connection
        .prepare(INSERT_TRANSACTION_SQL)
        .run(
          event.eventId,
          terminalId,
          storeId,
          sequence,
          event.eventType,
          event.occurredAt,
          eventJson,
          payloadSha256,
          createdAt,
        );
      this.#database.connection.prepare(INSERT_OUTBOX_SQL).run(event.eventId, createdAt);

      return { event, payloadSha256, outboxStatus: 'PENDING', createdAt };
    });
  }

  /** A retry must reproduce the original record; different content under the same ID is a conflict. */
  #rebuildExisting(
    eventDraft: Omit<LocalEventDraft, 'terminalId' | 'storeId'>,
    existing: ExistingTransaction,
  ): LocalEventRecord {
    const event = parsePosEvent({
      ...eventDraft,
      terminalSequence: existing.terminalSequence.toString(),
    });
    const payloadSha256 = hashPosEvent(event);

    if (payloadSha256 !== existing.payloadSha256) {
      throw new AppError(
        'EVENT_ID_PAYLOAD_CONFLICT',
        `Event ${event.eventId} is already stored with different content`,
      );
    }

    return {
      event,
      payloadSha256,
      outboxStatus: 'PENDING',
      createdAt: existing.createdAt,
    };
  }

  #findTransaction(eventId: string): ExistingTransaction | undefined {
    const row = this.#database.connection.prepare(FIND_TRANSACTION_SQL).get(eventId) as
      | { terminal_sequence: bigint | number; payload_sha256: string; created_at: string }
      | undefined;

    if (row === undefined) {
      return undefined;
    }

    return {
      terminalSequence: BigInt(row.terminal_sequence),
      payloadSha256: row.payload_sha256,
      createdAt: row.created_at,
    };
  }

  #allocateSequence(terminalId: string): bigint {
    const row = this.#database.connection.prepare(ALLOCATE_SEQUENCE_SQL).get(terminalId) as
      SequenceRow | undefined;

    if (row === undefined) {
      throw new AppError(
        'INTERNAL_ERROR',
        `Could not allocate a local sequence for terminal ${terminalId}`,
      );
    }

    return BigInt(row.last_sequence);
  }
}
