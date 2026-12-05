import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { hashCanonical } from '../../../shared/hashing/canonical-json.js';
import { parsePosEvent, type PosEvent } from '../../../shared/events/pos-event.js';
import { createLogger } from '../../../shared/logging/logger.js';
import type { Database } from '../../../shared/db/database.js';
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
import { BatchWorker } from '../../../workers/batch/batch-worker.js';
import { BatchWorkerBacklogDrainer } from '../../../workers/batch/backlog-drainer.js';
import { SalesBatchProcessor } from '../../sales/infrastructure/sales-batch-processor.js';
import { PostgresBusinessDayCloser } from './postgres-business-day-closer.js';
import { BacklogNotDrainedError } from './business-day-ledger.js';
import { BusinessDayCloseWorker } from './business-day-close-worker.js';

/**
 * Business-day close and late adjustments through the real worker and PostgreSQL (T021).
 *
 * Proven here: the 02:00 half-open boundary in two store zones (including a non-integral offset),
 * the close draining a batch the store delivered before the cutoff into its own day (ADR-022), a
 * delay to a day that is not drained at all being refused, a late sale and a late return posting to
 * the next open day while the closed day's record and totals stay byte-identical, idempotent and
 * concurrent closes, a failed close leaving the day OPEN, unresolved dependencies counted at close
 * and settled later as adjustments, and the scheduled worker closing only days whose window ended.
 */
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const logger = createLogger({ level: 'silent', environment: 'test' });
const STORE_ID = 'STORE-DAY-CLOSE';
const TERMINAL_ID = 'TERMINAL-DAY-CLOSE';
const IST_STORE_ID = 'STORE-DAY-CLOSE-IST';
const IST_TERMINAL_ID = 'TERMINAL-DAY-CLOSE-IST';
const TIME_ZONE = 'America/New_York';
const IST_ZONE = 'Asia/Kolkata';

const probe = await probePostgres();

if (!probe.available) {
  console.warn(
    `PostgreSQL is not reachable at ${describeDatabaseTarget(databaseUrlFromEnvironment())}; skipping business-day close integration tests (${probe.reason ?? 'unknown reason'}). Start it with "docker compose up -d postgres".`,
  );
}

const describeWithDatabase = probe.available ? describe : describe.skip;

let sequenceCounter = 0;

/** Terminal sequences are unique per terminal; a shared ascending counter keeps every test valid. */
function nextSequence(): string {
  sequenceCounter += 1;
  return String(sequenceCounter);
}

interface SaleOptions {
  readonly sequence: string;
  readonly saleReference: string;
  readonly amountMinor?: string;
  readonly occurredAt?: string;
}

function saleEvent(options: SaleOptions): PosEvent {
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

function returnEvent(options: {
  readonly sequence: string;
  readonly referenceEventId: string;
  readonly amountMinor: string;
  readonly occurredAt?: string;
}): PosEvent {
  return parsePosEvent({
    eventId: randomUUID(),
    terminalSequence: options.sequence,
    schemaVersion: 1,
    eventType: 'return',
    occurredAt: options.occurredAt ?? '2026-12-04T15:00:00Z',
    currencyCode: 'USD',
    amountMinor: options.amountMinor,
    referenceEventId: options.referenceEventId,
    customerId: null,
    giftCardId: null,
    payload: {
      lines: [{ saleLineId: 'L1', quantity: '1', amountMinor: options.amountMinor }],
    },
  });
}

function commandFor(
  storeId: string,
  terminalId: string,
  events: readonly PosEvent[],
): AcceptBatchCommand {
  const batchId = randomUUID();

  return {
    batchId,
    terminalId,
    storeId,
    clientCreatedAt: '2026-12-04T15:00:00Z',
    payloadSha256: hashCanonical({ batchId, terminalId, storeId, events }),
    events,
  };
}

describeWithDatabase('business-day close', () => {
  let scratch: ScratchDatabase;
  let database: Database;
  let ingestion: PostgresIngestionRepository;
  let closer: PostgresBusinessDayCloser;

  beforeAll(async () => {
    scratch = await createScratchDatabase(logger);
    database = scratch.database;
    await runRepositoryMigrations(database, logger);

    await database.pool.query(
      `INSERT INTO stores (store_id, name, timezone, currency_code, status)
       VALUES ($1, 'Close store', $2, 'USD', 'ACTIVE'),
              ($3, 'Close store IST', $4, 'USD', 'ACTIVE')`,
      [STORE_ID, TIME_ZONE, IST_STORE_ID, IST_ZONE],
    );
    await database.pool.query(
      `INSERT INTO terminals (terminal_id, store_id, token_hash, status)
       VALUES ($1, $2, 'unused-in-these-tests', 'ACTIVE'),
              ($3, $4, 'unused-in-these-tests', 'ACTIVE')`,
      [TERMINAL_ID, STORE_ID, IST_TERMINAL_ID, IST_STORE_ID],
    );

    ingestion = new PostgresIngestionRepository(database);
    closer = createCloser(database);
  });

  afterAll(async () => {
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
          processor: new SalesBatchProcessor(),
          logger,
          pollIntervalMs: 5,
          sleep: () => Promise.resolve(),
        }),
      ),
    );
  }

  function worker(): BatchWorker {
    return new BatchWorker({
      database,
      processor: new SalesBatchProcessor(),
      logger,
      pollIntervalMs: 5,
      sleep: () => Promise.resolve(),
    });
  }

  async function accept(
    events: readonly PosEvent[],
    storeId: string = STORE_ID,
    terminalId: string = TERMINAL_ID,
  ): Promise<AcceptBatchCommand> {
    const command = commandFor(storeId, terminalId, events);
    await ingestion.acceptBatch(command);
    return command;
  }

  async function processAll(): Promise<void> {
    let outcome = await worker().processNextBatch();

    while (outcome.kind !== 'IDLE') {
      outcome = await worker().processNextBatch();
    }
  }

  interface EventStateRow {
    readonly status: string;
    readonly reason_code: string | null;
    readonly posting_business_day: string | null;
  }

  async function eventState(eventId: string): Promise<EventStateRow | undefined> {
    const result = await database.pool.query<EventStateRow>(
      `SELECT status, reason_code, posting_business_day::text AS posting_business_day
         FROM event_processing_state WHERE event_id = $1`,
      [eventId],
    );
    return result.rows[0];
  }

  async function batchStatus(batchId: string): Promise<string | undefined> {
    const result = await database.pool.query<{ status: string }>(
      `SELECT status FROM ingestion_batches WHERE batch_id = $1`,
      [batchId],
    );
    return result.rows[0]?.status;
  }

  async function postingsFor(eventId: string) {
    const result = await database.pool.query<{
      posting_type: string;
      category: string;
      signed_amount_minor: string;
      original_business_day: string;
      posting_business_day: string;
      reference_posting_id: string | null;
    }>(
      `SELECT posting_type, category, signed_amount_minor::text AS signed_amount_minor,
              original_business_day::text AS original_business_day,
              posting_business_day::text AS posting_business_day,
              reference_posting_id
         FROM financial_postings WHERE source_event_id = $1`,
      [eventId],
    );
    return result.rows;
  }

  async function totalsFor(storeId: string, businessDay: string) {
    const result = await database.pool.query<{
      sales_minor: string;
      returns_minor: string;
      voids_minor: string;
      adjustments_minor: string;
      net_sales_minor: string;
    }>(
      `SELECT sales_minor::text AS sales_minor, returns_minor::text AS returns_minor,
              voids_minor::text AS voids_minor, adjustments_minor::text AS adjustments_minor,
              net_sales_minor::text AS net_sales_minor
         FROM store_day_totals
        WHERE store_id = $1 AND business_day = $2`,
      [storeId, businessDay],
    );
    return result.rows;
  }

  interface CloseRecordRow {
    readonly close_id: string;
    readonly totals_sha256: string;
    readonly totals_snapshot: {
      readonly unresolvedDependencies: { readonly count: number; readonly eventIds: string[] };
      readonly undrainedBatches: number;
    };
    readonly closed_at: Date;
    readonly accepted_batch_watermark: Date | null;
  }

  async function closeRecord(
    storeId: string,
    businessDay: string,
  ): Promise<CloseRecordRow | undefined> {
    const result = await database.pool.query<CloseRecordRow>(
      `SELECT close_id, totals_sha256, totals_snapshot, closed_at, accepted_batch_watermark
         FROM business_day_close_records
        WHERE store_id = $1 AND business_day = $2`,
      [storeId, businessDay],
    );
    return result.rows[0];
  }

  interface DayRow {
    readonly status: string;
    readonly closed_at: Date | null;
    readonly close_hash: string | null;
    readonly unresolved_dependency_count: number;
    readonly starts_at: Date;
    readonly closes_at: Date;
  }

  async function dayRow(storeId: string, businessDay: string): Promise<DayRow | undefined> {
    const result = await database.pool.query<DayRow>(
      `SELECT status, closed_at, close_hash, unresolved_dependency_count,
              starts_at, closes_at
         FROM business_days
        WHERE store_id = $1 AND business_day = $2`,
      [storeId, businessDay],
    );
    return result.rows[0];
  }

  it('assigns 01:59:59, 02:00:00 and 02:00:01 to the business day the store zone owns', async () => {
    const before = saleEvent({
      sequence: nextSequence(),
      saleReference: 'SALE-015959',
      amountMinor: '100',
      occurredAt: '2026-12-05T06:59:59Z',
    });
    const exactly = saleEvent({
      sequence: nextSequence(),
      saleReference: 'SALE-020000',
      amountMinor: '200',
      occurredAt: '2026-12-05T07:00:00Z',
    });
    const after = saleEvent({
      sequence: nextSequence(),
      saleReference: 'SALE-020001',
      amountMinor: '300',
      occurredAt: '2026-12-05T07:00:01Z',
    });

    await accept([before, exactly, after]);
    await processAll();

    expect([
      (await postingsFor(before.eventId))[0]?.posting_business_day,
      (await postingsFor(exactly.eventId))[0]?.posting_business_day,
      (await postingsFor(after.eventId))[0]?.posting_business_day,
    ]).toEqual(['2026-12-04', '2026-12-05', '2026-12-05']);

    expect(await totalsFor(STORE_ID, '2026-12-04')).toEqual([
      {
        sales_minor: '100',
        returns_minor: '0',
        voids_minor: '0',
        adjustments_minor: '0',
        net_sales_minor: '100',
      },
    ]);
    expect(await totalsFor(STORE_ID, '2026-12-05')).toEqual([
      {
        sales_minor: '500',
        returns_minor: '0',
        voids_minor: '0',
        adjustments_minor: '0',
        net_sales_minor: '500',
      },
    ]);
  });

  it('uses the IANA zone rather than UTC at the cutoff (Asia/Kolkata, +05:30)', async () => {
    const before = saleEvent({
      sequence: nextSequence(),
      saleReference: 'SALE-IST-015959',
      amountMinor: '100',
      occurredAt: '2026-12-04T20:29:59Z',
    });
    const exactly = saleEvent({
      sequence: nextSequence(),
      saleReference: 'SALE-IST-020000',
      amountMinor: '200',
      occurredAt: '2026-12-04T20:30:00Z',
    });
    const after = saleEvent({
      sequence: nextSequence(),
      saleReference: 'SALE-IST-020001',
      amountMinor: '300',
      occurredAt: '2026-12-04T20:30:01Z',
    });

    await accept([before, exactly, after], IST_STORE_ID, IST_TERMINAL_ID);
    await processAll();

    expect([
      (await postingsFor(before.eventId))[0]?.posting_business_day,
      (await postingsFor(exactly.eventId))[0]?.posting_business_day,
      (await postingsFor(after.eventId))[0]?.posting_business_day,
    ]).toEqual(['2026-12-04', '2026-12-05', '2026-12-05']);
  });

  it('posts a late sale to the next open day and leaves the closed day untouched', async () => {
    const onTime = saleEvent({
      sequence: nextSequence(),
      saleReference: 'SALE-MONDAY',
      amountMinor: '1000',
      occurredAt: '2026-12-01T02:00:00Z',
    });
    await accept([onTime]);
    await processAll();
    expect((await postingsFor(onTime.eventId))[0]?.posting_business_day).toBe('2026-11-30');

    const closed = await closer.close({
      storeId: STORE_ID,
      businessDay: '2026-11-30',
      now: new Date('2026-12-01T07:00:00Z'),
    });
    expect(closed.alreadyClosed).toBe(false);
    expect(closed.totals).toEqual([
      {
        currencyCode: 'USD',
        salesMinor: '1000',
        returnsMinor: '0',
        voidsMinor: '0',
        adjustmentsMinor: '0',
        netSalesMinor: '1000',
      },
    ]);

    const recordBefore = await closeRecord(STORE_ID, '2026-11-30');
    const dayBefore = await dayRow(STORE_ID, '2026-11-30');

    // Monday 21:30 local, uploaded after Monday closed: Aptos's late-event scenario.
    const late = saleEvent({
      sequence: nextSequence(),
      saleReference: 'SALE-MONDAY-LATE',
      amountMinor: '450',
      occurredAt: '2026-12-01T02:30:00Z',
    });
    await accept([late]);
    await processAll();

    expect(await postingsFor(late.eventId)).toEqual([
      {
        posting_type: 'LATE_ADJUSTMENT',
        category: 'ADJUSTMENTS',
        signed_amount_minor: '450',
        original_business_day: '2026-11-30',
        posting_business_day: '2026-12-01',
        reference_posting_id: null,
      },
    ]);
    expect(await totalsFor(STORE_ID, '2026-12-01')).toEqual([
      {
        sales_minor: '0',
        returns_minor: '0',
        voids_minor: '0',
        adjustments_minor: '450',
        net_sales_minor: '450',
      },
    ]);
    expect(await eventState(late.eventId)).toEqual({
      status: 'APPLIED',
      reason_code: null,
      posting_business_day: '2026-12-01',
    });

    // The closed day's report, its sealed row and its projection are unchanged.
    expect(await closeRecord(STORE_ID, '2026-11-30')).toEqual(recordBefore);
    expect(await dayRow(STORE_ID, '2026-11-30')).toEqual(dayBefore);
    expect(await totalsFor(STORE_ID, '2026-11-30')).toEqual([
      {
        sales_minor: '1000',
        returns_minor: '0',
        voids_minor: '0',
        adjustments_minor: '0',
        net_sales_minor: '1000',
      },
    ]);
  });

  it('posts a late return as a negative adjustment linked to the sale posting', async () => {
    const sale = saleEvent({
      sequence: nextSequence(),
      saleReference: 'SALE-RETURNED-LATE',
      amountMinor: '1250',
      occurredAt: '2026-12-01T02:00:00Z',
    });
    await accept([sale]);
    await processAll();
    await closer.close({
      storeId: STORE_ID,
      businessDay: '2026-11-30',
      now: new Date('2026-12-01T07:00:00Z'),
    });

    const salePosting = await database.pool.query<{ posting_id: string }>(
      `SELECT posting_id FROM financial_postings
        WHERE source_event_id = $1 AND posting_line_key = 'SALE'`,
      [sale.eventId],
    );

    const returned = returnEvent({
      sequence: nextSequence(),
      referenceEventId: sale.eventId,
      amountMinor: '500',
      occurredAt: '2026-12-01T02:45:00Z',
    });
    await accept([returned]);
    await processAll();

    expect(await postingsFor(returned.eventId)).toEqual([
      {
        posting_type: 'LATE_ADJUSTMENT',
        category: 'ADJUSTMENTS',
        signed_amount_minor: '-500',
        original_business_day: '2026-11-30',
        posting_business_day: '2026-12-01',
        reference_posting_id: salePosting.rows[0]?.posting_id,
      },
    ]);
    expect(await totalsFor(STORE_ID, '2026-12-01')).toEqual([
      {
        sales_minor: '0',
        returns_minor: '0',
        voids_minor: '0',
        adjustments_minor: '-500',
        net_sales_minor: '-500',
      },
    ]);
    expect(await totalsFor(STORE_ID, '2026-11-30')).toEqual([
      {
        sales_minor: '1250',
        returns_minor: '0',
        voids_minor: '0',
        adjustments_minor: '0',
        net_sales_minor: '1250',
      },
    ]);
  });

  it('drains a batch received before the cutoff into the day instead of posting an adjustment', async () => {
    const sale = saleEvent({
      sequence: nextSequence(),
      saleReference: 'SALE-BACKLOG',
      amountMinor: '1250',
      occurredAt: '2026-12-04T14:58:00Z',
    });
    const command = await accept([sale]);

    // The store delivered the batch and the API accepted it, but no worker has run yet. Real time
    // is still inside the 2026-12-05T07:00:00Z window end, so it was received before the cutoff.
    expect(await batchStatus(command.batchId)).toBe('ACCEPTED');
    expect(await postingsFor(sale.eventId)).toEqual([]);


    const closed = await closer.close({
      storeId: STORE_ID,
      businessDay: '2026-12-04',
      now: new Date('2026-12-05T07:00:00Z'),
    });

    // The close processed the backlog, so the sale is in its own day, not in an adjustment.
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
    expect(await postingsFor(sale.eventId)).toMatchObject([
      {
        posting_type: 'SALE',
        signed_amount_minor: '1250',
        original_business_day: '2026-12-04',
        posting_business_day: '2026-12-04',
      },
    ]);
    expect(await eventState(sale.eventId)).toEqual({
      status: 'APPLIED',
      reason_code: null,
      posting_business_day: '2026-12-04',
    });
    expect(await batchStatus(command.batchId)).toBe('COMPLETED');

    // Nothing leaked into the next day as an adjustment.
    expect(await totalsFor(STORE_ID, '2026-12-05')).toEqual([]);
    expect((await closeRecord(STORE_ID, '2026-12-04'))?.totals_snapshot).toMatchObject({
      undrainedBatches: 0,
    });
  });

  it('refuses to seal a day while a batch received before the cutoff is unprocessed', async () => {
    const sale = saleEvent({ sequence: nextSequence(), saleReference: 'SALE-UNDRAINED' });
    const undrainedCommand = await accept([sale]);

    // The batch must still be inside the drain window the close uses: received before the day's
    // window end. Otherwise there is nothing to refuse and the close legitimately seals.
    expect(await batchStatus(undrainedCommand.batchId)).toBe('ACCEPTED');

    // A caller that seals directly gets the refusal: the day must not be published over a batch
    // whose events belong to it.
    const closeNow = new Date(Date.now() + 6 * 60 * 60 * 1000);
    expect(closeNow.getTime()).toBeGreaterThan(Date.now());
    await expect(
      database.withTransaction((client) =>
        closer.closeInTransaction(client, {
          storeId: STORE_ID,
          businessDay: '2026-12-04',
          now: closeNow,
        }),
      ),
    ).rejects.toThrow(BacklogNotDrainedError);

    // Nothing was written: no day row, no record, no posting, no totals.
    expect(await dayRow(STORE_ID, '2026-12-04')).toBeUndefined();
    expect(await closeRecord(STORE_ID, '2026-12-04')).toBeUndefined();
    expect(await postingsFor(sale.eventId)).toEqual([]);
    expect(await totalsFor(STORE_ID, '2026-12-04')).toEqual([]);

    // The draining close still seals it, with the event in its own day.
    const closed = await closer.close({
      storeId: STORE_ID,
      businessDay: '2026-12-04',
      now: closeNow,
    });

    expect(closed.totals[0]?.salesMinor).toBe('1250');
    expect(await dayRow(STORE_ID, '2026-12-04')).toMatchObject({ status: 'CLOSED' });
  });

  it('repeating a close returns the stored record and writes nothing', async () => {
    const sale = saleEvent({ sequence: nextSequence(), saleReference: 'SALE-CLOSE-TWICE' });
    await accept([sale]);
    await processAll();

    const first = await closer.close({
      storeId: STORE_ID,
      businessDay: '2026-12-04',
      now: new Date('2026-12-05T07:00:00Z'),
    });
    const firstRecord = await closeRecord(STORE_ID, '2026-12-04');

    const second = await closer.close({
      storeId: STORE_ID,
      businessDay: '2026-12-04',
      now: new Date('2026-12-06T07:00:00Z'),
    });

    expect(first.alreadyClosed).toBe(false);
    expect(second.alreadyClosed).toBe(true);
    expect(second.closeId).toBe(first.closeId);
    expect(second.totalsSha256).toBe(first.totalsSha256);
    expect(second.closedAt).toEqual(first.closedAt);
    expect(await closeRecord(STORE_ID, '2026-12-04')).toEqual(firstRecord);

    const count = await database.pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM business_day_close_records WHERE store_id = $1`,
      [STORE_ID],
    );
    expect(count.rows[0]?.count).toBe(1);
  });

  it('seals a closed day and its close record against every later change', async () => {
    const sale = saleEvent({ sequence: nextSequence(), saleReference: 'SALE-SEALED' });
    await accept([sale]);
    await processAll();
    await closer.close({
      storeId: STORE_ID,
      businessDay: '2026-12-04',
      now: new Date('2026-12-05T07:00:00Z'),
    });

    await expect(
      database.pool.query(
        `UPDATE business_days SET status = 'OPEN'
          WHERE store_id = $1 AND business_day = '2026-12-04'`,
        [STORE_ID],
      ),
    ).rejects.toThrow(/is CLOSED and cannot change/);

    await expect(
      database.pool.query(
        `DELETE FROM business_days WHERE store_id = $1 AND business_day = '2026-12-04'`,
        [STORE_ID],
      ),
    ).rejects.toThrow(/is CLOSED and cannot be deleted/);

    await expect(
      database.pool.query(
        `UPDATE business_day_close_records SET totals_sha256 = $2 WHERE store_id = $1`,
        [STORE_ID, 'e'.repeat(64)],
      ),
    ).rejects.toThrow(/append-only/);

    await expect(
      database.pool.query(`DELETE FROM business_day_close_records WHERE store_id = $1`, [STORE_ID]),
    ).rejects.toThrow(/append-only/);

    // A CLOSED day cannot even be inserted without the evidence that seals it.
    await expect(
      database.pool.query(
        `INSERT INTO business_days (store_id, business_day, starts_at, closes_at, status)
         VALUES ($1, '2026-12-09', '2026-12-09T07:00:00Z', '2026-12-10T07:00:00Z', 'CLOSED')`,
        [STORE_ID],
      ),
    ).rejects.toMatchObject({ code: '23514' });

    expect((await totalsFor(STORE_ID, '2026-12-04'))[0]?.sales_minor).toBe('1250');
    expect(await dayRow(STORE_ID, '2026-12-04')).toMatchObject({ status: 'CLOSED' });
  });

  it('produces one close record for concurrent close requests', async () => {
    const sale = saleEvent({ sequence: nextSequence(), saleReference: 'SALE-CONCURRENT-CLOSE' });
    await accept([sale]);
    await processAll();

    const [left, right] = await Promise.all([
      closer.close({
        storeId: STORE_ID,
        businessDay: '2026-12-04',
        now: new Date('2026-12-05T07:00:00Z'),
      }),
      closer.close({
        storeId: STORE_ID,
        businessDay: '2026-12-04',
        now: new Date('2026-12-05T07:00:00Z'),
      }),
    ]);

    expect(left.closeId).toBe(right.closeId);
    expect(left.totalsSha256).toBe(right.totalsSha256);
    expect([left.alreadyClosed, right.alreadyClosed].sort()).toEqual([false, true]);

    const count = await database.pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM business_day_close_records WHERE store_id = $1`,
      [STORE_ID],
    );
    expect(count.rows[0]?.count).toBe(1);
  });

  it('leaves the day OPEN when the close transaction fails, then succeeds on retry', async () => {
    const sale = saleEvent({ sequence: nextSequence(), saleReference: 'SALE-CRASHED-CLOSE' });
    await accept([sale]);
    await processAll();

    await expect(
      database.withTransaction(async (client) => {
        await closer.closeInTransaction(client, {
          storeId: STORE_ID,
          businessDay: '2026-12-04',
          now: new Date('2026-12-05T07:00:00Z'),
        });
        throw new Error('simulated crash before commit');
      }),
    ).rejects.toThrow('simulated crash before commit');

    expect(await dayRow(STORE_ID, '2026-12-04')).toMatchObject({
      status: 'OPEN',
      closed_at: null,
      close_hash: null,
    });
    expect(await closeRecord(STORE_ID, '2026-12-04')).toBeUndefined();

    const retried = await closer.close({
      storeId: STORE_ID,
      businessDay: '2026-12-04',
      now: new Date('2026-12-05T07:00:00Z'),
    });

    expect(retried.totals[0]?.salesMinor).toBe('1250');
    expect(await dayRow(STORE_ID, '2026-12-04')).toMatchObject({ status: 'CLOSED' });
  });

  it('counts unresolved dependencies at close and settles them as later adjustments', async () => {
    const sale = saleEvent({
      sequence: nextSequence(),
      saleReference: 'SALE-AFTER-CLOSE',
      amountMinor: '1250',
      occurredAt: '2026-12-01T02:00:00Z',
    });
    const returned = returnEvent({
      sequence: nextSequence(),
      referenceEventId: sale.eventId,
      amountMinor: '500',
      occurredAt: '2026-12-01T02:15:00Z',
    });

    // The return arrives first: it is parked as an unresolved dependency, with no posting.
    await accept([returned]);
    await processAll();
    expect(await eventState(returned.eventId)).toMatchObject({ status: 'PENDING_DEPENDENCY' });
    expect(await postingsFor(returned.eventId)).toEqual([]);

    const closed = await closer.close({
      storeId: STORE_ID,
      businessDay: '2026-11-30',
      now: new Date('2026-12-01T07:00:00Z'),
    });

    expect(closed.unresolvedDependencyCount).toBe(1);
    const record = await closeRecord(STORE_ID, '2026-11-30');
    expect(record?.totals_snapshot.unresolvedDependencies).toEqual({
      count: 1,
      eventIds: [returned.eventId],
    });
    expect(await dayRow(STORE_ID, '2026-11-30')).toMatchObject({
      unresolved_dependency_count: 1,
    });

    const recordBefore = await closeRecord(STORE_ID, '2026-11-30');

    // The sale finally arrives: both the sale and its return land on the next open day.
    await accept([sale]);
    await processAll();

    expect(await eventState(returned.eventId)).toEqual({
      status: 'APPLIED',
      reason_code: null,
      posting_business_day: '2026-12-01',
    });
    expect(await totalsFor(STORE_ID, '2026-12-01')).toEqual([
      {
        sales_minor: '0',
        returns_minor: '0',
        voids_minor: '0',
        adjustments_minor: '750',
        net_sales_minor: '750',
      },
    ]);
    expect(await closeRecord(STORE_ID, '2026-11-30')).toEqual(recordBefore);
    expect(await totalsFor(STORE_ID, '2026-11-30')).toEqual([]);
  });

  it('the scheduled worker closes due days and leaves a day whose window is open', async () => {
    await database.pool.query(
      `INSERT INTO business_days (store_id, business_day, starts_at, closes_at, status)
       VALUES ($1, '2026-11-30', '2026-11-30T07:00:00Z', '2026-12-01T07:00:00Z', 'OPEN'),
              ($1, '2026-12-02', '2026-12-02T07:00:00Z', '2026-12-03T07:00:00Z', 'OPEN')`,
      [STORE_ID],
    );

    const worker = new BusinessDayCloseWorker({
      closer,
      logger,
      pollIntervalMs: 1,
      sleep: () => Promise.resolve(),
    });

    const report = await worker.runOnce(new Date('2026-12-02T00:00:00Z'));

    expect(report.failed).toEqual([]);
    expect(report.closed.map((outcome) => outcome.businessDay)).toEqual(['2026-11-30']);
    expect(await dayRow(STORE_ID, '2026-11-30')).toMatchObject({ status: 'CLOSED' });
    expect(await dayRow(STORE_ID, '2026-12-02')).toMatchObject({ status: 'OPEN' });

    await worker.stop();
  });
});
