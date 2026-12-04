import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { hashCanonical } from '../../../shared/hashing/canonical-json.js';
import { parsePosEvent, type PosEvent } from '../../../shared/events/pos-event.js';
import { createLogger } from '../../../shared/logging/logger.js';
import { Database } from '../../../shared/db/database.js';
import {
  createScratchDatabase,
  databaseUrlFromEnvironment,
  describeDatabaseTarget,
  probePostgres,
  runRepositoryMigrations,
  type ScratchDatabase,
} from '../../../shared/db/testing/scratch-database.js';
import type { AcceptBatchCommand } from '../application/ingestion-repository.js';
import { PostgresIngestionRepository } from './postgres-ingestion-repository.js';

/** Rebuild a URL that points at the suite's throw-away database on the same server. */
function withDatabaseName(url: string, databaseName: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${databaseName}`;
  return parsed.toString();
}

/**
 * Ingestion acceptance against real PostgreSQL.
 *
 * Every acceptance rule is transactional database behaviour — identity comparison, rollback,
 * concurrency — so a fake pool would prove nothing.
 */
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const logger = createLogger({ level: 'silent', environment: 'test' });
const TERMINAL_ID = 'TERMINAL-INGEST';
const STORE_ID = 'STORE-INGEST';

const probe = await probePostgres();

if (!probe.available) {
  console.warn(
    `PostgreSQL is not reachable at ${describeDatabaseTarget(databaseUrlFromEnvironment())}; skipping ingestion integration tests (${probe.reason ?? 'unknown reason'}). Start it with "docker compose up -d postgres".`,
  );
}

const describeWithDatabase = probe.available ? describe : describe.skip;

function saleEvent(sequence: string, saleReference: string): PosEvent {
  return parsePosEvent({
    eventId: randomUUID(),
    terminalSequence: sequence,
    schemaVersion: 1,
    eventType: 'sale',
    occurredAt: '2026-12-04T14:58:00Z',
    currencyCode: 'USD',
    amountMinor: '1250',
    referenceEventId: null,
    customerId: null,
    giftCardId: null,
    payload: {
      saleReference,
      lines: [{ saleLineId: 'L1', sku: 'ITEM-1', quantity: '1', amountMinor: '1250' }],
    },
  });
}

function commandFor(
  events: readonly PosEvent[],
  batchId: string = randomUUID(),
): AcceptBatchCommand {
  return {
    batchId,
    terminalId: TERMINAL_ID,
    storeId: STORE_ID,
    clientCreatedAt: '2026-12-04T15:00:00Z',
    payloadSha256: hashCanonical({ batchId, terminalId: TERMINAL_ID, storeId: STORE_ID, events }),
    events,
  };
}

describeWithDatabase('PostgresIngestionRepository', () => {
  let scratch: ScratchDatabase;
  let database: Database;
  /** A second pool, so the race test uses two independent sessions like two API instances. */
  let secondDatabase: Database;
  let repository: PostgresIngestionRepository;
  let secondRepository: PostgresIngestionRepository;

  beforeAll(async () => {
    scratch = await createScratchDatabase(logger);
    database = scratch.database;
    await runRepositoryMigrations(database, logger);

    await database.pool.query(
      `INSERT INTO stores (store_id, name, timezone, currency_code, status)
       VALUES ($1, 'Ingestion store', 'America/New_York', 'USD', 'ACTIVE'),
              ('STORE-OTHER', 'Other store', 'America/New_York', 'USD', 'ACTIVE')`,
      [STORE_ID],
    );
    await database.pool.query(
      `INSERT INTO terminals (terminal_id, store_id, token_hash, status)
       VALUES ($1, $2, $3, 'ACTIVE')`,
      [TERMINAL_ID, STORE_ID, 'unused-in-these-tests'],
    );

    repository = new PostgresIngestionRepository(database);
    secondDatabase = new Database(
      {
        connectionString: withDatabaseName(databaseUrlFromEnvironment(), scratch.databaseName),
        applicationName: 'aptos-p2-pos-ledger:test-second',
        maxConnections: 2,
        connectionTimeoutMs: 5_000,
        idleTimeoutMs: 1_000,
        statementTimeoutMs: 5_000,
      },
      logger,
    );
    secondRepository = new PostgresIngestionRepository(secondDatabase);
  });

  afterAll(async () => {
    await secondDatabase.close();
    await scratch.drop();
  });

  beforeEach(async () => {
    await database.pool.query(
      'TRUNCATE ingestion_batches, pos_events, event_processing_state CASCADE',
    );
  });

  async function countRows(table: 'ingestion_batches' | 'pos_events'): Promise<number> {
    const result = await database.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM ${table}`,
    );
    return Number(result.rows[0]?.count ?? '0');
  }

  it('commits the batch, events and initial processing state together', async () => {
    const events = [saleEvent('1', 'SALE-1'), saleEvent('2', 'SALE-2')];
    const command = commandFor(events);

    const receipt = await repository.acceptBatch(command);

    expect(receipt).toMatchObject({
      created: true,
      batchId: command.batchId,
      status: 'ACCEPTED',
      acceptedCount: 2,
      duplicateCount: 0,
    });
    expect(await countRows('pos_events')).toBe(2);

    const states = await database.pool.query<{ status: string }>(
      'SELECT status FROM event_processing_state ORDER BY status',
    );
    expect(states.rows.map((row) => row.status)).toEqual(['RECEIVED', 'RECEIVED']);

    const stored = await database.pool.query<{ payload_sha256: string }>(
      'SELECT payload_sha256 FROM ingestion_batches WHERE batch_id = $1',
      [command.batchId],
    );
    expect(stored.rows[0]?.payload_sha256).toBe(command.payloadSha256);

    const batch = await repository.getBatch(command.batchId, STORE_ID);
    expect(batch).toMatchObject({
      batchId: command.batchId,
      status: 'ACCEPTED',
      eventCount: 2,
      counts: { stored: 2, pending: 2, applied: 0, rejected: 0, quarantined: 0 },
    });
  });

  it('returns the committed state for an identical retry without writing again', async () => {
    const command = commandFor([saleEvent('1', 'SALE-1')]);
    await repository.acceptBatch(command);

    const retry = await repository.acceptBatch(command);

    expect(retry).toMatchObject({ created: false, duplicateCount: 1, acceptedCount: 0 });
    expect(await countRows('ingestion_batches')).toBe(1);
    expect(await countRows('pos_events')).toBe(1);
  });

  it('rejects a reused batch id with a different payload and keeps the original', async () => {
    const command = commandFor([saleEvent('1', 'SALE-1')]);
    await repository.acceptBatch(command);

    const changed = commandFor([saleEvent('2', 'SALE-CHANGED')], command.batchId);

    await expect(repository.acceptBatch(changed)).rejects.toMatchObject({
      code: 'BATCH_ID_CONFLICT',
    });
    expect(await countRows('ingestion_batches')).toBe(1);
    expect(await countRows('pos_events')).toBe(1);
  });

  it('treats the same event id and hash in a new batch as a duplicate', async () => {
    const event = saleEvent('1', 'SALE-1');
    const first = commandFor([event]);
    await repository.acceptBatch(first);

    const second = commandFor([event]);
    const receipt = await repository.acceptBatch(second);

    expect(receipt).toMatchObject({ created: true, acceptedCount: 0, duplicateCount: 1 });
    expect(await countRows('pos_events')).toBe(1);

    const inspected = await repository.getEvent(event.eventId, STORE_ID);
    expect(inspected?.event.batchId).toBe(first.batchId);
  });

  it('rejects a changed event payload and rolls back the whole batch', async () => {
    const event = saleEvent('1', 'SALE-1');
    await repository.acceptBatch(commandFor([event]));

    const changed = saleEvent('3', 'SALE-CHANGED');
    const conflicting = parsePosEvent({ ...changed, eventId: event.eventId });
    const batchId = randomUUID();

    await expect(
      repository.acceptBatch(commandFor([saleEvent('2', 'SALE-NEW'), conflicting], batchId)),
    ).rejects.toMatchObject({ code: 'EVENT_ID_PAYLOAD_CONFLICT' });

    const batches = await database.pool.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM ingestion_batches WHERE batch_id = $1',
      [batchId],
    );
    expect(batches.rows[0]?.count).toBe('0');
  });

  it('rejects terminal sequence reuse by a different event', async () => {
    await repository.acceptBatch(commandFor([saleEvent('1', 'SALE-1')]));

    const reused = saleEvent('1', 'SALE-OTHER');
    const batchId = randomUUID();

    await expect(repository.acceptBatch(commandFor([reused], batchId))).rejects.toMatchObject({
      code: 'BUSINESS_RULE_VIOLATION',
    });

    const batches = await database.pool.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM ingestion_batches WHERE batch_id = $1',
      [batchId],
    );
    expect(batches.rows[0]?.count).toBe('0');
    expect(await countRows('pos_events')).toBe(1);
  });

  it('accepts one durable batch when two API instances race with the same identity', async () => {
    const command = commandFor([saleEvent('1', 'SALE-1'), saleEvent('2', 'SALE-2')]);

    const receipts = await Promise.all([
      repository.acceptBatch(command),
      secondRepository.acceptBatch(command),
    ]);

    expect(receipts.map((receipt) => receipt.created).sort()).toEqual([false, true]);
    expect(receipts.reduce((total, receipt) => total + receipt.acceptedCount, 0)).toBe(2);
    expect(await countRows('ingestion_batches')).toBe(1);
    expect(await countRows('pos_events')).toBe(2);
  });

  it('scopes batch and event reads to the terminal store', async () => {
    const event = saleEvent('1', 'SALE-1');
    const command = commandFor([event]);
    await repository.acceptBatch(command);

    await expect(repository.getBatch(command.batchId, 'STORE-OTHER')).resolves.toBeUndefined();
    await expect(repository.getEvent(event.eventId, 'STORE-OTHER')).resolves.toBeUndefined();
    await expect(repository.getBatch(randomUUID(), STORE_ID)).resolves.toBeUndefined();
    await expect(repository.getEvent(randomUUID(), STORE_ID)).resolves.toBeUndefined();

    const inspected = await repository.getEvent(event.eventId, STORE_ID);
    expect(inspected).toMatchObject({
      event: {
        eventId: event.eventId,
        eventType: 'sale',
        terminalSequence: '1',
        amountMinor: '1250',
        currencyCode: 'USD',
      },
      processing: { status: 'RECEIVED', attempts: 0, postingBusinessDay: null },
      dependencies: [],
      postings: [],
    });
    expect(inspected?.event.payloadSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(inspected?.event.payload)).toContain('SALE-1');
  });
});
