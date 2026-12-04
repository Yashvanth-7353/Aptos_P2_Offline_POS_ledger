import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createLogger } from '../logging/logger.js';
import type { Database } from './database.js';
import type { MigrationReport } from './migrations.js';
import {
  createScratchDatabase,
  databaseUrlFromEnvironment,
  describeDatabaseTarget,
  probePostgres,
  runRepositoryMigrations,
  type ScratchDatabase,
} from './testing/scratch-database.js';

/**
 * Constraint tests for the core POS event-storage schema (T010).
 *
 * Every assertion is made against real PostgreSQL, because the acceptance criteria are database
 * behaviour: foreign keys, uniqueness, and allowed-state checks. A mocked client would only prove
 * that the SQL string was passed along.
 */
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const logger = createLogger({ level: 'silent', environment: 'test' });

const STORE_ID = 'STORE-12';
const TERMINAL_ID = 'TERM-12-03';
const BATCH_ID = '018f0000-0000-7000-8000-000000000001';
const CORE_TABLES = [
  'stores',
  'terminals',
  'ingestion_batches',
  'pos_events',
  'event_processing_state',
  'event_dependencies',
] as const;

const probe = await probePostgres();

if (!probe.available) {
  console.warn(
    `PostgreSQL is not reachable at ${describeDatabaseTarget(databaseUrlFromEnvironment())}; skipping schema integration tests (${probe.reason ?? 'unknown reason'}). Start it with "docker compose up -d postgres".`,
  );
}

const describeWithDatabase = probe.available ? describe : describe.skip;

interface EventOverrides {
  readonly eventId?: string;
  readonly terminalSequence?: string;
  readonly eventType?: string;
  readonly amountMinor?: number | null;
}

describeWithDatabase('core POS event-storage schema', () => {
  let scratch: ScratchDatabase;
  let database: Database;
  let firstRun: MigrationReport;
  let saleEventId: string;

  async function insertEvent(overrides: EventOverrides = {}): Promise<string> {
    const eventId = overrides.eventId ?? randomUUID();

    await database.pool.query(
      `INSERT INTO pos_events (
         event_id, terminal_id, store_id, batch_id, terminal_sequence, schema_version,
         event_type, occurred_at, currency_code, amount_minor, payload, payload_sha256
       ) VALUES ($1, $2, $3, $4, $5, 1, $6, now(), 'USD', $7, '{}'::jsonb, $8)`,
      [
        eventId,
        TERMINAL_ID,
        STORE_ID,
        BATCH_ID,
        overrides.terminalSequence ?? randomUUID().slice(0, 8),
        overrides.eventType ?? 'sale',
        overrides.amountMinor === undefined ? 1_250 : overrides.amountMinor,
        'b'.repeat(64),
      ],
    );

    return eventId;
  }

  beforeAll(async () => {
    scratch = await createScratchDatabase(logger);
    database = scratch.database;
    firstRun = await runRepositoryMigrations(database, logger);

    await database.pool.query(
      `INSERT INTO stores (store_id, name, timezone, currency_code, status)
       VALUES ($1, 'Store 12', 'America/New_York', 'USD', 'ACTIVE')`,
      [STORE_ID],
    );
    await database.pool.query(
      `INSERT INTO terminals (terminal_id, store_id, token_hash, status)
       VALUES ($1, $2, $3, 'ACTIVE')`,
      [TERMINAL_ID, STORE_ID, 'a'.repeat(64)],
    );
    await database.pool.query(
      `INSERT INTO ingestion_batches (
         batch_id, terminal_id, store_id, payload_sha256, event_count, status
       ) VALUES ($1, $2, $3, $4, 1, 'ACCEPTED')`,
      [BATCH_ID, TERMINAL_ID, STORE_ID, 'c'.repeat(64)],
    );

    saleEventId = await insertEvent({ terminalSequence: '1' });
  });

  afterAll(async () => {
    await scratch.drop();
  });

  it('applies the core schema once and reports it as already applied on the next run', async () => {
    expect(firstRun.applied.map((migration) => migration.version)).toContain('20261204120000');
    expect(firstRun.discovered).toBeGreaterThanOrEqual(1);

    const secondRun = await runRepositoryMigrations(database, logger);

    expect(secondRun.applied).toEqual([]);
    expect(secondRun.alreadyApplied).toContain('20261204120000');

    for (const table of CORE_TABLES) {
      const result = await database.pool.query<{ name: string | null }>(
        'SELECT to_regclass($1)::text AS name',
        [`public.${table}`],
      );
      expect(result.rows[0]?.name).toBe(table);
    }
  });

  it('rejects a terminal registered to an unknown store', async () => {
    const insert = database.pool.query(
      `INSERT INTO terminals (terminal_id, store_id, token_hash, status)
       VALUES ($1, 'STORE-MISSING', $2, 'ACTIVE')`,
      ['TERM-ORPHAN', 'd'.repeat(64)],
    );

    await expect(insert).rejects.toMatchObject({ code: '23503' });
  });

  it('rejects a batch submitted for an unknown terminal', async () => {
    const insert = database.pool.query(
      `INSERT INTO ingestion_batches (
         batch_id, terminal_id, store_id, payload_sha256, event_count, status
       ) VALUES ($1, 'TERM-MISSING', $2, $3, 1, 'ACCEPTED')`,
      [randomUUID(), STORE_ID, 'e'.repeat(64)],
    );

    await expect(insert).rejects.toMatchObject({ code: '23503' });
  });

  it('rejects an event that belongs to no accepted batch', async () => {
    const insert = database.pool.query(
      `INSERT INTO pos_events (
         event_id, terminal_id, store_id, batch_id, terminal_sequence, schema_version,
         event_type, occurred_at, currency_code, amount_minor, payload, payload_sha256
       ) VALUES ($1, $2, $3, $4, 2, 1, 'sale', now(), 'USD', 100, '{}'::jsonb, $5)`,
      [randomUUID(), TERMINAL_ID, STORE_ID, randomUUID(), 'f'.repeat(64)],
    );

    await expect(insert).rejects.toMatchObject({ code: '23503' });
  });

  it('rejects processing state for an event that was never accepted', async () => {
    const insert = database.pool.query(
      `INSERT INTO event_processing_state (event_id, status) VALUES ($1, 'RECEIVED')`,
      [randomUUID()],
    );

    await expect(insert).rejects.toMatchObject({ code: '23503' });
  });

  it('rejects a duplicate event identity', async () => {
    // A different terminal sequence isolates the primary-key violation from the sequence rule.
    const insert = insertEvent({ eventId: saleEventId, terminalSequence: '99' });

    await expect(insert).rejects.toMatchObject({ code: '23505' });
  });

  it('rejects reuse of a terminal sequence by a different event', async () => {
    const insert = insertEvent({ terminalSequence: '1' });

    await expect(insert).rejects.toMatchObject({ code: '23505' });
  });

  it('rejects a duplicate dependency row', async () => {
    const dependentEventId = await insertEvent({ terminalSequence: '10' });
    const prerequisiteEventId = await insertEvent({ terminalSequence: '11' });

    const insert = () =>
      database.pool.query(
        `INSERT INTO event_dependencies (
           dependent_event_id, prerequisite_event_id, dependency_type, status
         ) VALUES ($1, $2, 'RETURN_REQUIRES_SALE', 'UNRESOLVED')`,
        [dependentEventId, prerequisiteEventId],
      );

    await insert();
    await expect(insert()).rejects.toMatchObject({ code: '23505' });
  });

  it('accepts a return whose referenced sale has not been received yet', async () => {
    // reference_event_id deliberately has no foreign key, otherwise out-of-order arrival could not
    // be parked and resolved later.
    const returnEventId = await insertEvent({ terminalSequence: '12', eventType: 'return' });
    const unknownSaleId = randomUUID();

    await database.pool.query('UPDATE pos_events SET reference_event_id = $1 WHERE event_id = $2', [
      unknownSaleId,
      returnEventId,
    ]);

    const stored = await database.pool.query<{ reference_event_id: string }>(
      'SELECT reference_event_id FROM pos_events WHERE event_id = $1',
      [returnEventId],
    );

    expect(stored.rows[0]?.reference_event_id).toBe(unknownSaleId);
  });

  it('rejects an unknown batch status and a non-positive event count', async () => {
    const badStatus = database.pool.query(
      `INSERT INTO ingestion_batches (
         batch_id, terminal_id, store_id, payload_sha256, event_count, status
       ) VALUES ($1, $2, $3, $4, 1, 'LOST')`,
      [randomUUID(), TERMINAL_ID, STORE_ID, '1'.repeat(64)],
    );
    await expect(badStatus).rejects.toMatchObject({ code: '23514' });

    const zeroEvents = database.pool.query(
      `INSERT INTO ingestion_batches (
         batch_id, terminal_id, store_id, payload_sha256, event_count, status
       ) VALUES ($1, $2, $3, $4, 0, 'ACCEPTED')`,
      [randomUUID(), TERMINAL_ID, STORE_ID, '2'.repeat(64)],
    );
    await expect(zeroEvents).rejects.toMatchObject({ code: '23514' });
  });

  it('rejects an unknown event type, a negative amount and an unknown processing status', async () => {
    await expect(
      insertEvent({ terminalSequence: '20', eventType: 'refund' }),
    ).rejects.toMatchObject({ code: '23514' });

    await expect(insertEvent({ terminalSequence: '21', amountMinor: -1 })).rejects.toMatchObject({
      code: '23514',
    });

    const badProcessingStatus = database.pool.query(
      `INSERT INTO event_processing_state (event_id, status) VALUES ($1, 'DONE')`,
      [saleEventId],
    );
    await expect(badProcessingStatus).rejects.toMatchObject({ code: '23514' });
  });

  it('creates the indexes ingestion, deduplication and dependency lookup rely on', async () => {
    const expectedIndexes = [
      'idx_batches_ready',
      'idx_event_state_pending',
      'idx_pos_events_batch',
      'idx_pos_events_reference',
      'idx_pos_events_store_occurred',
      'idx_event_dependencies_prerequisite',
    ];

    const indexes = await database.pool.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes
       WHERE schemaname = 'public' AND indexname = ANY($1)`,
      [expectedIndexes],
    );

    expect(indexes.rows.map((row) => row.indexname).sort()).toEqual([...expectedIndexes].sort());

    // The worker claim indexes are partial: scanning every terminal event would defeat their purpose.
    const partial = indexes.rows.filter((row) =>
      ['idx_batches_ready', 'idx_event_state_pending'].includes(row.indexname),
    );
    expect(partial).toHaveLength(2);
    expect(partial.every((row) => row.indexdef.includes('WHERE'))).toBe(true);
  });
});
