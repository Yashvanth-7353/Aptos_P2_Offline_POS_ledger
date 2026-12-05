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
import { PostgresIngestionRepository } from '../../ingestion/infrastructure/postgres-ingestion-repository.js';
import type { AcceptBatchCommand } from '../../ingestion/application/ingestion-repository.js';
import type { ClaimedEvent } from '../../../workers/batch/batch-processor.js';
import { BatchWorker } from '../../../workers/batch/batch-worker.js';
import { BatchWorkerBacklogDrainer } from '../../../workers/batch/backlog-drainer.js';
import { SalesBatchProcessor } from '../../sales/infrastructure/sales-batch-processor.js';
import { PostgresBusinessDayCloser } from './postgres-business-day-closer.js';

/**
 * Close-versus-posting concurrency against real PostgreSQL (T021, ADR-022).
 *
 * Two pools model two application replicas. The tests force the interleavings with a barrier
 * instead of relying on timing luck: a posting that commits first is waited for and included, a
 * batch another worker already claimed is waited for rather than skipped, and a final racing test
 * asserts without a barrier that a drained event lands exactly once inside the closed day.
 *
 * The required invariant is that an event is either inside the close or posted as a later
 * adjustment: never lost, never double-posted, never written into an already closed day.
 */
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const logger = createLogger({ level: 'silent', environment: 'test' });
const STORE_ID = 'STORE-CLOSE-RACE';
const TERMINAL_ID = 'TERMINAL-CLOSE-RACE';
const TIME_ZONE = 'America/New_York';

const probe = await probePostgres();

if (!probe.available) {
  console.warn(
    `PostgreSQL is not reachable at ${describeDatabaseTarget(databaseUrlFromEnvironment())}; skipping close/post concurrency tests (${probe.reason ?? 'unknown reason'}). Start it with "docker compose up -d postgres".`,
  );
}

const describeWithDatabase = probe.available ? describe : describe.skip;

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason?: unknown): void;
}

function deferred<T>(): Deferred<T> {
  const box: { resolve?: (value: T) => void; reject?: (reason?: unknown) => void } = {};
  const promise = new Promise<T>((resolve, reject) => {
    box.resolve = resolve;
    box.reject = reject;
  });

  return {
    promise,
    resolve(value: T) {
      box.resolve?.(value);
    },
    reject(reason?: unknown) {
      box.reject?.(reason);
    },
  };
}

/** `settled` means the promise finished inside the window; `blocked` means it waited on a lock. */
async function settleWithin(promise: Promise<unknown>, milliseconds: number): Promise<string> {
  return Promise.race([
    promise.then(
      () => 'settled',
      () => 'settled',
    ),
    new Promise<string>((resolve) => setTimeout(() => resolve('blocked'), milliseconds)),
  ]);
}

let sequenceCounter = 0;

function nextSequence(): string {
  sequenceCounter += 1;
  return String(sequenceCounter);
}

function saleEvent(options: {
  readonly sequence: string;
  readonly saleReference: string;
  readonly amountMinor?: string;
  readonly occurredAt?: string;
}): PosEvent {
  const amountMinor = options.amountMinor ?? '1250';

  return parsePosEvent({
    eventId: randomUUID(),
    terminalSequence: options.sequence,
    schemaVersion: 1,
    eventType: 'sale',
    occurredAt: options.occurredAt ?? '2026-12-04T14:58:00Z',
    currencyCode: 'USD',
    amountMinor,
    referenceEventId: null,
    customerId: null,
    giftCardId: null,
    payload: {
      saleReference: options.saleReference,
      lines: [{ saleLineId: 'L1', sku: 'ITEM-1', quantity: '1', amountMinor }],
    },
  });
}

function claimedFrom(event: PosEvent): ClaimedEvent {
  return {
    eventId: event.eventId,
    eventType: event.eventType,
    occurredAt: event.occurredAt,
    currencyCode: event.currencyCode,
    amountMinor: event.amountMinor,
    referenceEventId: event.referenceEventId,
    customerId: event.customerId,
    giftCardId: event.giftCardId,
    payload: event.payload,
  };
}

describeWithDatabase('close and posting concurrency', () => {
  let scratch: ScratchDatabase;
  let database: Database;
  let replica: Database;
  let ingestion: PostgresIngestionRepository;
  let closer: PostgresBusinessDayCloser;
  let replicaCloser: PostgresBusinessDayCloser;
  const processor = new SalesBatchProcessor();

  beforeAll(async () => {
    scratch = await createScratchDatabase(logger);
    database = scratch.database;

    // A second pool against the same database models a second application replica; correctness must
    // come from PostgreSQL row locks, never from in-process coordination.
    const replicaUrl = new URL(databaseUrlFromEnvironment());
    replicaUrl.pathname = `/${scratch.databaseName}`;
    replica = new Database(
      {
        connectionString: replicaUrl.toString(),
        applicationName: 'aptos-p2-pos-ledger:test-replica',
        maxConnections: 4,
        connectionTimeoutMs: 5_000,
        idleTimeoutMs: 1_000,
        statementTimeoutMs: 5_000,
      },
      logger,
    );

    await runRepositoryMigrations(database, logger);

    await database.pool.query(
      `INSERT INTO stores (store_id, name, timezone, currency_code, status)
       VALUES ($1, 'Close race store', $2, 'USD', 'ACTIVE')`,
      [STORE_ID, TIME_ZONE],
    );
    await database.pool.query(
      `INSERT INTO terminals (terminal_id, store_id, token_hash, status)
       VALUES ($1, $2, 'unused-in-these-tests', 'ACTIVE')`,
      [TERMINAL_ID, STORE_ID],
    );

    ingestion = new PostgresIngestionRepository(database);
    closer = createCloser(database);
    replicaCloser = createCloser(replica);
  });

  afterAll(async () => {
    await replica.close();
    await scratch.drop();
  });

  beforeEach(async () => {
    sequenceCounter = 0;
    await database.pool.query(
      `TRUNCATE ingestion_batches, pos_events, event_processing_state, event_dependencies,
                sale_aggregates, sale_line_aggregates, financial_postings, store_day_totals,
                projection_generations, active_projection_generation,
                projection_partition_offsets, business_day_close_records, business_days CASCADE`,
    );
  });

  /** The close drains through the same batch worker the worker role runs (ADR-022). */
  function createCloser(target: Database): PostgresBusinessDayCloser {
    return new PostgresBusinessDayCloser(
      target,
      new BatchWorkerBacklogDrainer(
        new BatchWorker({
          database: target,
          processor,
          logger,
          pollIntervalMs: 5,
          sleep: () => Promise.resolve(),
        }),
      ),
    );
  }

  async function accept(events: readonly PosEvent[]): Promise<AcceptBatchCommand> {
    const batchId = randomUUID();
    const command: AcceptBatchCommand = {
      batchId,
      terminalId: TERMINAL_ID,
      storeId: STORE_ID,
      clientCreatedAt: '2026-12-04T15:00:00Z',
      payloadSha256: hashCanonical({ batchId, terminalId: TERMINAL_ID, storeId: STORE_ID, events }),
      events,
    };
    await ingestion.acceptBatch(command);
    return command;
  }

  function processInTransaction(
    target: Database,
    command: AcceptBatchCommand,
    hold?: { readonly entered: Deferred<void>; readonly gate: Promise<void> },
  ) {
    return target.withTransaction(async (client) => {
      const result = await processor.process(
        {
          batchId: command.batchId,
          terminalId: TERMINAL_ID,
          storeId: STORE_ID,
          eventCount: command.events.length,
          attemptCount: 1,
          events: command.events.map((event) => claimedFrom(event)),
        },
        client,
      );
      hold?.entered.resolve();

      if (hold !== undefined) {
        await hold.gate;
      }

      return result;
    });
  }

  async function batchStatus(batchId: string): Promise<string | undefined> {
    const result = await database.pool.query<{ status: string }>(
      `SELECT status FROM ingestion_batches WHERE batch_id = $1`,
      [batchId],
    );
    return result.rows[0]?.status;
  }

  async function postingFor(eventId: string) {
    const result = await database.pool.query<{
      posting_type: string;
      posting_business_day: string;
    }>(
      `SELECT posting_type, posting_business_day::text AS posting_business_day
         FROM financial_postings WHERE source_event_id = $1`,
      [eventId],
    );
    return result.rows;
  }

  async function totalsFor(businessDay: string) {
    const result = await database.pool.query<{
      sales_minor: string;
      adjustments_minor: string;
    }>(
      `SELECT sales_minor::text AS sales_minor, adjustments_minor::text AS adjustments_minor
         FROM store_day_totals WHERE store_id = $1 AND business_day = $2`,
      [STORE_ID, businessDay],
    );
    return result.rows[0];
  }

  async function dayRow(businessDay: string) {
    const result = await database.pool.query(
      `SELECT status FROM business_days WHERE store_id = $1 AND business_day = $2`,
      [STORE_ID, businessDay],
    );
    return result.rows[0] as { status: string } | undefined;
  }

  it('includes a posting that committed before the close took the day lock', async () => {
    const sale = saleEvent({ sequence: nextSequence(), saleReference: 'SALE-POST-FIRST' });
    const command = await accept([sale]);

    const entered = deferred<void>();
    const gate = deferred<void>();
    const posting = processInTransaction(database, command, { entered, gate: gate.promise });

    await entered.promise;

    // The posting still holds the store ledger and day locks; the close must wait for it.
    const closePromise = replicaCloser.close({
      storeId: STORE_ID,
      businessDay: '2026-12-04',
      now: new Date('2026-12-05T07:00:00Z'),
    });
    expect(await settleWithin(closePromise, 300)).toBe('blocked');

    gate.resolve();
    await posting;

    const outcome = await closePromise;

    expect(outcome.alreadyClosed).toBe(false);
    expect(outcome.totals).toEqual([
      {
        currencyCode: 'USD',
        salesMinor: '1250',
        returnsMinor: '0',
        voidsMinor: '0',
        adjustmentsMinor: '0',
        netSalesMinor: '1250',
      },
    ]);
    expect(await postingFor(sale.eventId)).toEqual([
      { posting_type: 'SALE', posting_business_day: '2026-12-04' },
    ]);
    expect(await dayRow('2026-12-04')).toEqual({ status: 'CLOSED' });
  });

  it('waits for a batch another worker already claimed, then includes its event', async () => {
    const sale = saleEvent({ sequence: nextSequence(), saleReference: 'SALE-IN-FLIGHT' });
    const command = await accept([sale]);

    const entered = deferred<void>();
    const gate = deferred<void>();

    // Another worker's claim on the batch row, not yet committed.
    const holder = database.withTransaction(async (client) => {
      await client.query(`SELECT 1 FROM ingestion_batches WHERE batch_id = $1 FOR UPDATE`, [
        command.batchId,
      ]);
      entered.resolve();
      await gate.promise;
    });

    await entered.promise;

    // The close must not skip the claimed batch: it has to know the outcome before it seals.
    const closePromise = replicaCloser.close({
      storeId: STORE_ID,
      businessDay: '2026-12-04',
      now: new Date('2026-12-05T07:00:00Z'),
    });
    expect(await settleWithin(closePromise, 300)).toBe('blocked');

    gate.resolve();
    await holder;

    const closed = await closePromise;

    expect(closed.alreadyClosed).toBe(false);
    expect(closed.undrainedBatchCount).toBe(0);
    expect(closed.totals).toEqual([
      {
        currencyCode: 'USD',
        salesMinor: '1250',
        returnsMinor: '0',
        voidsMinor: '0',
        adjustmentsMinor: '0',
        netSalesMinor: '1250',
      },
    ]);
    expect(await postingFor(sale.eventId)).toEqual([
      { posting_type: 'SALE', posting_business_day: '2026-12-04' },
    ]);
    expect(await batchStatus(command.batchId)).toBe('COMPLETED');
    expect(await dayRow('2026-12-04')).toEqual({ status: 'CLOSED' });
  });

  it('never loses or double-posts an event that races a close, repeatedly', async () => {
    // The clock is real and advances while the loop runs. A day that closes late by more than one
    // day would push its received-before-cutoff batch into the next day, so the loop is skipped
    // when the iteration's own close time has passed the window that started the previous day.
    const closedAt = new Date();
    const days = [4, 6, 8].filter((day) => {
      const windowEnd = new Date(
        `2026-12-0${day}T07:00:00Z`,
      );

      return windowEnd.getTime() >= closedAt.getTime() + 60_000;
    });

    for (const day of days) {
    // Each iteration closes one day whose only batch is the racing sale; the other days in the
    // loop are never closed, so every iteration starts from a clean pair of days.
    for (const day of [4, 6, 8]) {
      const businessDay = `2026-12-0${day}`;

      const sale = saleEvent({
        sequence: nextSequence(),
        saleReference: `SALE-RACE-${day}`,
        occurredAt: `2026-12-0${day}T14:58:00Z`,
      });
      const command = await accept([sale]);

      const [closed] = await Promise.all([
        closer.close({
          storeId: STORE_ID,
          businessDay,
          now: new Date(`2026-12-0${day + 1}T07:00:00Z`),
        }),
        processInTransaction(replica, command),
      ]);
      expect(await batchStatus(command.batchId)).toBe('COMPLETED');

      // The batch was received before the cutoff, so whichever transaction posts it, it belongs to
      // the day being closed (ADR-022); the loser of the race replays idempotently.
      expect(await postingFor(sale.eventId)).toEqual([
        { posting_type: 'SALE', posting_business_day: businessDay },
      ]);
      expect(closed.totals).toEqual([
        {
          currencyCode: 'USD',
          salesMinor: '1250',
          returnsMinor: '0',
          voidsMinor: '0',
          adjustmentsMinor: '0',
          netSalesMinor: '1250',
        },
      ]);
      expect(await totalsFor(businessDay)).toEqual({
        sales_minor: '1250',
        adjustments_minor: '0',
      });
      expect(await batchStatus(command.batchId)).toBe('COMPLETED');
    }
  });
});
