import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppError } from '../../shared/errors/app-error.js';
import { hashCanonical } from '../../shared/hashing/canonical-json.js';
import { parsePosEvent, type PosEvent } from '../../shared/events/pos-event.js';
import { createLogger } from '../../shared/logging/logger.js';
import { Database } from '../../shared/db/database.js';
import {
  createScratchDatabase,
  databaseUrlFromEnvironment,
  describeDatabaseTarget,
  probePostgres,
  runRepositoryMigrations,
  type ScratchDatabase,
} from '../../shared/db/testing/scratch-database.js';
import { PostgresIngestionRepository } from '../../modules/ingestion/infrastructure/postgres-ingestion-repository.js';
import type { AcceptBatchCommand } from '../../modules/ingestion/application/ingestion-repository.js';
import { startWorker } from '../../bootstrap/worker.js';
import type { AppConfig } from '../../bootstrap/config/app-config.js';
import { BatchWorker } from './batch-worker.js';
import {
  PermanentProcessingFailure,
  type BatchProcessor,
  type ClaimedBatch,
} from './batch-processor.js';

/**
 * Batch worker against real PostgreSQL.
 *
 * Claiming, atomicity and retry are database behaviour: row locks must exclude a second worker and
 * a failed processor must leave no partial effect. The processor is faked, because business effects
 * are T019.
 */
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const logger = createLogger({ level: 'silent', environment: 'test' });
const TERMINAL_ID = 'TERMINAL-WORKER';
const STORE_ID = 'STORE-WORKER';

const probe = await probePostgres();

if (!probe.available) {
  console.warn(
    `PostgreSQL is not reachable at ${describeDatabaseTarget(databaseUrlFromEnvironment())}; skipping worker integration tests (${probe.reason ?? 'unknown reason'}). Start it with "docker compose up -d postgres".`,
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

function commandFor(events: readonly PosEvent[]): AcceptBatchCommand {
  const batchId = randomUUID();

  return {
    batchId,
    terminalId: TERMINAL_ID,
    storeId: STORE_ID,
    clientCreatedAt: '2026-12-04T15:00:00Z',
    payloadSha256: hashCanonical({ batchId, terminalId: TERMINAL_ID, storeId: STORE_ID, events }),
    events,
  };
}

/** Marks every event applied, like a successful processor of any event type would. */
const applyAll: BatchProcessor = {
  process(batch: ClaimedBatch) {
    return Promise.resolve({
      eventUpdates: batch.events.map((event) => ({ eventId: event.eventId, status: 'APPLIED' })),
    });
  },
};

function withDatabaseName(url: string, databaseName: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${databaseName}`;
  return parsed.toString();
}

describeWithDatabase('BatchWorker', () => {
  let scratch: ScratchDatabase;
  let database: Database;
  let ingestion: PostgresIngestionRepository;

  beforeAll(async () => {
    scratch = await createScratchDatabase(logger);
    database = scratch.database;
    await runRepositoryMigrations(database, logger);

    await database.pool.query(
      `INSERT INTO stores (store_id, name, timezone, currency_code, status)
       VALUES ($1, 'Worker store', 'America/New_York', 'USD', 'ACTIVE')`,
      [STORE_ID],
    );
    await database.pool.query(
      `INSERT INTO terminals (terminal_id, store_id, token_hash, status)
       VALUES ($1, $2, 'unused-in-these-tests', 'ACTIVE')`,
      [TERMINAL_ID, STORE_ID],
    );

    ingestion = new PostgresIngestionRepository(database);
  });

  afterAll(async () => {
    await scratch.drop();
  });

  beforeEach(async () => {
    await database.pool.query(
      'TRUNCATE ingestion_batches, pos_events, event_processing_state CASCADE',
    );
  });

  function workerWith(processor: BatchProcessor, options: { maxAttempts?: number } = {}) {
    return new BatchWorker({
      database,
      processor,
      logger,
      pollIntervalMs: 5,
      sleep: () => Promise.resolve(),
      ...(options.maxAttempts === undefined ? {} : { maxAttempts: options.maxAttempts }),
    });
  }

  async function batchStatus(batchId: string): Promise<{
    status: string;
    attempt_count: number;
    completed_at: Date | null;
  }> {
    const result = await database.pool.query<{
      status: string;
      attempt_count: number;
      completed_at: Date | null;
    }>('SELECT status, attempt_count, completed_at FROM ingestion_batches WHERE batch_id = $1', [
      batchId,
    ]);
    const row = result.rows[0];

    if (row === undefined) {
      throw new Error(`batch ${batchId} is missing`);
    }

    return row;
  }

  async function eventStatuses(batchId: string): Promise<string[]> {
    const result = await database.pool.query<{ status: string }>(
      `SELECT state.status
         FROM pos_events AS event
         JOIN event_processing_state AS state ON state.event_id = event.event_id
        WHERE event.batch_id = $1
        ORDER BY state.status`,
      [batchId],
    );

    return result.rows.map((row) => row.status);
  }

  it('claims a batch, applies event states and completes it atomically', async () => {
    const command = commandFor([saleEvent('1', 'SALE-1'), saleEvent('2', 'SALE-2')]);
    await ingestion.acceptBatch(command);
    const worker = workerWith(applyAll);

    const outcome = await worker.processNextBatch();

    expect(outcome).toMatchObject({
      kind: 'COMPLETED',
      batchId: command.batchId,
      status: 'COMPLETED',
      applied: 2,
      pending: 0,
    });
    expect(await eventStatuses(command.batchId)).toEqual(['APPLIED', 'APPLIED']);

    const batch = await batchStatus(command.batchId);
    expect(batch.status).toBe('COMPLETED');
    expect(batch.attempt_count).toBe(1);
    expect(batch.completed_at).not.toBeNull();
  });

  it('reports a batch whose events remain pending as COMPLETED_WITH_PENDING', async () => {
    const event = saleEvent('1', 'SALE-1');
    const command = commandFor([event]);
    await ingestion.acceptBatch(command);
    const processor: BatchProcessor = {
      process: () =>
        Promise.resolve({
          eventUpdates: [
            { eventId: event.eventId, status: 'PENDING_DEPENDENCY', reasonCode: 'SALE_MISSING' },
          ],
        }),
    };

    const outcome = await workerWith(processor).processNextBatch();

    expect(outcome).toMatchObject({
      kind: 'COMPLETED',
      status: 'COMPLETED_WITH_PENDING',
      applied: 0,
      pending: 1,
    });
    expect((await batchStatus(command.batchId)).status).toBe('COMPLETED_WITH_PENDING');
  });

  it('rolls back a failed attempt and lets another worker retry it', async () => {
    const event = saleEvent('1', 'SALE-1');
    const command = commandFor([event]);
    await ingestion.acceptBatch(command);

    const failing: BatchProcessor = {
      async process(batch, client) {
        await client.query(
          `UPDATE event_processing_state SET status = 'APPLIED' WHERE event_id = $1`,
          [batch.events[0]?.eventId],
        );
        throw new AppError('DATABASE_UNAVAILABLE', 'simulated processing failure');
      },
    };

    const first = await workerWith(failing).processNextBatch();

    expect(first).toMatchObject({
      kind: 'RETRY_SCHEDULED',
      batchId: command.batchId,
      errorCode: 'DATABASE_UNAVAILABLE',
      attempts: 1,
    });
    expect(await eventStatuses(command.batchId)).toEqual(['RECEIVED']);
    expect(await batchStatus(command.batchId)).toMatchObject({
      status: 'FAILED_RETRYABLE',
      attempt_count: 1,
      completed_at: null,
    });

    const retry = await workerWith(applyAll).processNextBatch();

    expect(retry).toMatchObject({ kind: 'COMPLETED', batchId: command.batchId });
    expect(await eventStatuses(command.batchId)).toEqual(['APPLIED']);
    expect(await batchStatus(command.batchId)).toMatchObject({
      status: 'COMPLETED',
      attempt_count: 2,
    });
  });

  it('stops retrying at the attempt bound and records FAILED_FINAL', async () => {
    const command = commandFor([saleEvent('1', 'SALE-1')]);
    await ingestion.acceptBatch(command);

    const failing: BatchProcessor = {
      process: () => Promise.reject(new AppError('DATABASE_UNAVAILABLE', 'still failing')),
    };
    const worker = workerWith(failing, { maxAttempts: 2 });

    await expect(worker.processNextBatch()).resolves.toMatchObject({
      kind: 'RETRY_SCHEDULED',
      attempts: 1,
    });
    await expect(worker.processNextBatch()).resolves.toMatchObject({
      kind: 'FAILED_FINAL',
      attempts: 2,
    });
    await expect(worker.processNextBatch()).resolves.toEqual({ kind: 'IDLE' });
  });

  it('treats a permanent processor failure as FAILED_FINAL on the first attempt', async () => {
    const command = commandFor([saleEvent('1', 'SALE-1')]);
    await ingestion.acceptBatch(command);

    const permanent: BatchProcessor = {
      process: () =>
        Promise.reject(new PermanentProcessingFailure('EVENT_QUARANTINED', 'unprocessable batch')),
    };

    await expect(workerWith(permanent).processNextBatch()).resolves.toMatchObject({
      kind: 'FAILED_FINAL',
      errorCode: 'EVENT_QUARANTINED',
      attempts: 1,
    });
    expect(await eventStatuses(command.batchId)).toEqual(['RECEIVED']);
    await expect(workerWith(applyAll).processNextBatch()).resolves.toEqual({ kind: 'IDLE' });
  });

  it('never gives two workers the same batch', async () => {
    const first = commandFor([saleEvent('1', 'SALE-1')]);
    await ingestion.acceptBatch(first);

    const secondDatabase = new Database(
      {
        connectionString: withDatabaseName(databaseUrlFromEnvironment(), scratch.databaseName),
        applicationName: 'aptos-p2-pos-ledger:test-worker-2',
        maxConnections: 2,
        connectionTimeoutMs: 5_000,
        idleTimeoutMs: 1_000,
        statementTimeoutMs: 5_000,
      },
      logger,
    );
    const otherWorker = new BatchWorker({
      database: secondDatabase,
      processor: applyAll,
      logger,
      pollIntervalMs: 5,
      sleep: () => Promise.resolve(),
    });

    try {
      const outcomes = await Promise.all([
        workerWith(applyAll).processNextBatch(),
        otherWorker.processNextBatch(),
      ]);

      expect(outcomes.map((outcome) => outcome.kind).sort()).toEqual(['COMPLETED', 'IDLE']);
      expect(await batchStatus(first.batchId)).toMatchObject({
        status: 'COMPLETED',
        attempt_count: 1,
      });
    } finally {
      await secondDatabase.close();
    }
  });

  it('processes two different batches concurrently without overlap', async () => {
    const first = commandFor([saleEvent('1', 'SALE-1')]);
    const second = commandFor([saleEvent('2', 'SALE-2')]);
    await ingestion.acceptBatch(first);
    await ingestion.acceptBatch(second);

    const secondDatabase = new Database(
      {
        connectionString: withDatabaseName(databaseUrlFromEnvironment(), scratch.databaseName),
        applicationName: 'aptos-p2-pos-ledger:test-worker-3',
        maxConnections: 2,
        connectionTimeoutMs: 5_000,
        idleTimeoutMs: 1_000,
        statementTimeoutMs: 5_000,
      },
      logger,
    );

    try {
      const otherWorker = new BatchWorker({
        database: secondDatabase,
        processor: applyAll,
        logger,
        sleep: () => Promise.resolve(),
      });

      const outcomes = await Promise.all([
        workerWith(applyAll).processNextBatch(),
        otherWorker.processNextBatch(),
      ]);
      const batchIds = outcomes.map((outcome) =>
        outcome.kind === 'COMPLETED' ? outcome.batchId : null,
      );

      expect(outcomes.every((outcome) => outcome.kind === 'COMPLETED')).toBe(true);
      expect(new Set(batchIds).size).toBe(2);
    } finally {
      await secondDatabase.close();
    }
  });

  it('stops claiming new batches on stop and waits for the in-flight one', async () => {
    const batches = [
      commandFor([saleEvent('1', 'SALE-1')]),
      commandFor([saleEvent('2', 'SALE-2')]),
      commandFor([saleEvent('3', 'SALE-3')]),
    ];

    for (const batch of batches) {
      await ingestion.acceptBatch(batch);
    }

    let releaseFirst: (() => void) | undefined;
    const firstProcessed = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;
    const slowProcessor: BatchProcessor = {
      async process(batch: ClaimedBatch) {
        calls += 1;

        if (calls === 1) {
          await firstProcessed;
        }

        return {
          eventUpdates: batch.events.map((event) => ({
            eventId: event.eventId,
            status: 'APPLIED',
          })),
        };
      },
    };

    const worker = workerWith(slowProcessor);
    const run = worker.run();
    await vi.waitFor(() => expect(calls).toBe(1), { timeout: 5_000 });

    const stopping = worker.stop();
    releaseFirst?.();
    await stopping;
    await run;

    expect(worker.stopping).toBe(true);
    expect(calls).toBe(1);

    const statuses = await database.pool.query<{ status: string }>(
      'SELECT status FROM ingestion_batches ORDER BY received_at',
    );
    expect(statuses.rows.map((row) => row.status).sort()).toEqual([
      'ACCEPTED',
      'ACCEPTED',
      'COMPLETED',
    ]);
  });

  it('starts through the composition root and closes cleanly', async () => {
    const command = commandFor([saleEvent('1', 'SALE-1')]);
    await ingestion.acceptBatch(command);

    const config: AppConfig = {
      nodeEnv: 'test',
      logLevel: 'silent',
      databaseUrl: withDatabaseName(databaseUrlFromEnvironment(), scratch.databaseName),
      databasePoolMax: 2,
      databaseStatementTimeoutMs: 5_000,
      apiHost: '127.0.0.1',
      apiPort: 3001,
      terminalTokenSecret: 'x'.repeat(32),
      leaseHmacSecret: 'y'.repeat(32),
      batchMaxEvents: 10,
      batchMaxBytes: 4_096,
    };

    const handle = startWorker(applyAll, {
      config,
      logger,
      pollIntervalMs: 5,
      handleSignals: false,
    });

    await vi.waitFor(
      async () => {
        const status = await batchStatus(command.batchId);
        expect(status.status).toBe('COMPLETED');
      },
      { timeout: 10_000 },
    );

    await handle.stop();
    await handle.stop();

    expect((await batchStatus(command.batchId)).status).toBe('COMPLETED');
  });
});
