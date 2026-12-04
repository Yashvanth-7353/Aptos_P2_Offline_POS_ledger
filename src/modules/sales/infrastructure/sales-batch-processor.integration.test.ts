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
import {
  expectedSaleTotals,
  type OracleSale,
} from '../../../harness/verification/totals-oracle.js';
import { SalesBatchProcessor } from './sales-batch-processor.js';

/**
 * Sale processing through the real worker and PostgreSQL.
 *
 * These tests prove the acceptance criteria of T019: one aggregate and one financial effect for a
 * duplicate, posting totals that equal an independent oracle, and postings that cannot be changed
 * through any application path.
 */
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const logger = createLogger({ level: 'silent', environment: 'test' });
const STORE_ID = 'STORE-SALES';
const TERMINAL_ID = 'TERMINAL-SALES';
const TIME_ZONE = 'America/New_York';

const probe = await probePostgres();

if (!probe.available) {
  console.warn(
    `PostgreSQL is not reachable at ${describeDatabaseTarget(databaseUrlFromEnvironment())}; skipping sale-processing integration tests (${probe.reason ?? 'unknown reason'}). Start it with "docker compose up -d postgres".`,
  );
}

const describeWithDatabase = probe.available ? describe : describe.skip;

interface SaleOptions {
  readonly sequence: string;
  readonly saleReference: string;
  readonly amountMinor?: string;
  readonly occurredAt?: string;
  readonly currencyCode?: string;
  readonly lines?: readonly {
    saleLineId: string;
    sku: string;
    quantity: string;
    amountMinor: string;
  }[];
}

function saleEvent(options: SaleOptions): PosEvent {
  const amountMinor = options.amountMinor ?? '1250';
  const lines = options.lines ?? [{ saleLineId: 'L1', sku: 'ITEM-1', quantity: '1', amountMinor }];

  return parsePosEvent({
    eventId: randomUUID(),
    terminalSequence: options.sequence,
    schemaVersion: 1,
    eventType: 'sale',
    occurredAt: options.occurredAt ?? '2026-12-04T14:58:00Z',
    currencyCode: options.currencyCode ?? 'USD',
    amountMinor,
    referenceEventId: null,
    customerId: null,
    giftCardId: null,
    payload: { saleReference: options.saleReference, lines },
  });
}

function returnEvent(options: {
  sequence: string;
  referenceEventId: string;
  amountMinor: string;
}): PosEvent {
  return parsePosEvent({
    eventId: randomUUID(),
    terminalSequence: options.sequence,
    schemaVersion: 1,
    eventType: 'return',
    occurredAt: '2026-12-04T15:00:00Z',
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

describeWithDatabase('SalesBatchProcessor', () => {
  let scratch: ScratchDatabase;
  let database: Database;
  let ingestion: PostgresIngestionRepository;

  beforeAll(async () => {
    scratch = await createScratchDatabase(logger);
    database = scratch.database;
    await runRepositoryMigrations(database, logger);

    await database.pool.query(
      `INSERT INTO stores (store_id, name, timezone, currency_code, status)
       VALUES ($1, 'Sales store', $2, 'USD', 'ACTIVE')`,
      [STORE_ID, TIME_ZONE],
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
      'TRUNCATE ingestion_batches, pos_events, event_processing_state, event_dependencies, sale_aggregates, sale_line_aggregates, financial_postings, store_day_totals, projection_generations, active_projection_generation, projection_partition_offsets CASCADE',
    );
  });

  function worker(): BatchWorker {
    return new BatchWorker({
      database,
      processor: new SalesBatchProcessor(),
      logger,
      pollIntervalMs: 5,
      sleep: () => Promise.resolve(),
    });
  }

  async function accept(events: readonly PosEvent[]): Promise<AcceptBatchCommand> {
    const command = commandFor(events);
    await ingestion.acceptBatch(command);
    return command;
  }

  async function eventState(eventId: string) {
    const result = await database.pool.query<{
      status: string;
      posting_business_day: string | null;
    }>(
      `SELECT status, posting_business_day::text AS posting_business_day
         FROM event_processing_state WHERE event_id = $1`,
      [eventId],
    );
    return result.rows[0];
  }

  async function totalsRows() {
    const result = await database.pool.query<{
      store_id: string;
      business_day: string;
      currency_code: string;
      sales_minor: string;
      returns_minor: string;
      voids_minor: string;
      adjustments_minor: string;
      net_sales_minor: string;
    }>(
      `SELECT store_id, business_day::text AS business_day, currency_code,
              sales_minor::text AS sales_minor, returns_minor::text AS returns_minor,
              voids_minor::text AS voids_minor, adjustments_minor::text AS adjustments_minor,
              net_sales_minor::text AS net_sales_minor
         FROM store_day_totals
        ORDER BY store_id, business_day, currency_code`,
    );
    return result.rows;
  }

  it('records the aggregate, line identities, posting and projection together', async () => {
    const event = saleEvent({ sequence: '1', saleReference: 'SALE-1' });
    const command = await accept([event]);

    const outcome = await worker().processNextBatch();

    expect(outcome).toMatchObject({
      kind: 'COMPLETED',
      batchId: command.batchId,
      status: 'COMPLETED',
      applied: 1,
      pending: 0,
    });

    const aggregate = await database.pool.query<{
      sale_reference: string;
      sale_amount_minor: string;
      status: string;
      original_business_day: string;
    }>(
      `SELECT sale_reference, sale_amount_minor::text AS sale_amount_minor, status,
              original_business_day::text AS original_business_day
         FROM sale_aggregates WHERE sale_event_id = $1`,
      [event.eventId],
    );
    expect(aggregate.rows[0]).toEqual({
      sale_reference: 'SALE-1',
      sale_amount_minor: '1250',
      status: 'OPEN',
      original_business_day: '2026-12-04',
    });

    const lines = await database.pool.query<{ sale_line_id: string; sold_quantity: string }>(
      `SELECT sale_line_id, sold_quantity::text AS sold_quantity
         FROM sale_line_aggregates WHERE sale_event_id = $1`,
      [event.eventId],
    );
    expect(lines.rows).toEqual([{ sale_line_id: 'L1', sold_quantity: '1' }]);

    const postings = await database.pool.query<{
      posting_type: string;
      category: string;
      signed_amount_minor: string;
      original_business_day: string;
      posting_business_day: string;
      partition_sequence: string;
      currency_code: string;
    }>(
      `SELECT posting_type, category, signed_amount_minor::text AS signed_amount_minor,
              original_business_day::text AS original_business_day,
              posting_business_day::text AS posting_business_day,
              partition_sequence::text AS partition_sequence, currency_code
         FROM financial_postings`,
    );
    expect(postings.rows).toEqual([
      {
        posting_type: 'SALE',
        category: 'SALES',
        signed_amount_minor: '1250',
        original_business_day: '2026-12-04',
        posting_business_day: '2026-12-04',
        partition_sequence: '1',
        currency_code: 'USD',
      },
    ]);

    expect(await totalsRows()).toEqual([
      {
        store_id: STORE_ID,
        business_day: '2026-12-04',
        currency_code: 'USD',
        sales_minor: '1250',
        returns_minor: '0',
        voids_minor: '0',
        adjustments_minor: '0',
        net_sales_minor: '1250',
      },
    ]);

    expect(await eventState(event.eventId)).toEqual({
      status: 'APPLIED',
      posting_business_day: '2026-12-04',
    });

    const generation = await database.pool.query(
      `SELECT count(*)::int AS active FROM active_projection_generation WHERE projection_name = 'STORE_DAY_TOTALS'`,
    );
    expect(generation.rows[0]).toEqual({ active: 1 });
  });

  it('persists every sale line and totals their amounts', async () => {
    const event = saleEvent({
      sequence: '1',
      saleReference: 'SALE-MULTI',
      lines: [
        { saleLineId: 'L1', sku: 'ITEM-1', quantity: '2', amountMinor: '1000' },
        { saleLineId: 'L2', sku: 'ITEM-2', quantity: '1', amountMinor: '250' },
      ],
    });
    await accept([event]);

    await worker().processNextBatch();

    const lines = await database.pool.query<{ sale_line_id: string; sold_amount_minor: string }>(
      `SELECT sale_line_id, sold_amount_minor::text AS sold_amount_minor
         FROM sale_line_aggregates WHERE sale_event_id = $1 ORDER BY sale_line_id`,
      [event.eventId],
    );
    expect(lines.rows).toEqual([
      { sale_line_id: 'L1', sold_amount_minor: '1000' },
      { sale_line_id: 'L2', sold_amount_minor: '250' },
    ]);
    expect((await totalsRows())[0]?.sales_minor).toBe('1250');
  });

  it('creates one aggregate and one financial effect when the batch is processed twice', async () => {
    const event = saleEvent({ sequence: '1', saleReference: 'SALE-1' });
    const command = await accept([event]);
    await worker().processNextBatch();

    await database.pool.query(
      `UPDATE ingestion_batches SET status = 'ACCEPTED', completed_at = NULL WHERE batch_id = $1`,
      [command.batchId],
    );
    await database.pool.query(
      `UPDATE event_processing_state SET status = 'RECEIVED', processed_at = NULL WHERE event_id = $1`,
      [event.eventId],
    );

    expect(await worker().processNextBatch()).toMatchObject({
      kind: 'COMPLETED',
      batchId: command.batchId,
      applied: 1,
    });

    const counts = await database.pool.query<{ aggregates: number; postings: number }>(
      `SELECT (SELECT count(*)::int FROM sale_aggregates) AS aggregates,
              (SELECT count(*)::int FROM financial_postings) AS postings`,
    );
    expect(counts.rows[0]).toEqual({ aggregates: 1, postings: 1 });
    expect(await totalsRows()).toMatchObject([{ sales_minor: '1250', net_sales_minor: '1250' }]);

    const offsets = await database.pool.query<{ last_committed_sequence: string }>(
      `SELECT last_committed_sequence::text AS last_committed_sequence
         FROM projection_partition_offsets WHERE partition_key = $1`,
      [STORE_ID],
    );
    expect(offsets.rows[0]?.last_committed_sequence).toBe('1');
  });

  it('aggregates two sales and matches the independent oracle', async () => {
    const first = saleEvent({ sequence: '1', saleReference: 'SALE-1', amountMinor: '1250' });
    const second = saleEvent({ sequence: '2', saleReference: 'SALE-2', amountMinor: '750' });
    await accept([first, second]);

    await worker().processNextBatch();

    const oracleInputs: OracleSale[] = [
      {
        storeId: STORE_ID,
        occurredAt: '2026-12-04T14:58:00Z',
        currencyCode: 'USD',
        amountMinor: '1250',
      },
      {
        storeId: STORE_ID,
        occurredAt: '2026-12-04T14:58:00Z',
        currencyCode: 'USD',
        amountMinor: '750',
      },
    ];
    const expected = expectedSaleTotals(oracleInputs, TIME_ZONE);
    const actual = await totalsRows();

    expect(
      actual.map((row) => ({
        storeId: row.store_id,
        businessDay: row.business_day,
        currencyCode: row.currency_code,
        salesMinor: row.sales_minor,
        netSalesMinor: row.net_sales_minor,
      })),
    ).toEqual(expected);

    const sequences = await database.pool.query<{ partition_sequence: string }>(
      `SELECT partition_sequence::text AS partition_sequence FROM financial_postings
        ORDER BY partition_sequence`,
    );
    expect(sequences.rows.map((row) => row.partition_sequence)).toEqual(['1', '2']);
  });

  it('assigns sales to business days at the store-local 02:00 boundary', async () => {
    const beforeCutoff = saleEvent({
      sequence: '1',
      saleReference: 'SALE-LATE-NIGHT',
      amountMinor: '100',
      occurredAt: '2026-12-04T06:59:00Z',
    });
    const atCutoff = saleEvent({
      sequence: '2',
      saleReference: 'SALE-EARLY-MORNING',
      amountMinor: '200',
      occurredAt: '2026-12-04T07:00:00Z',
    });

    await accept([beforeCutoff]);
    await accept([atCutoff]);
    await worker().processNextBatch();
    await worker().processNextBatch();

    expect((await totalsRows()).map((row) => [row.business_day, row.sales_minor])).toEqual([
      ['2026-12-03', '100'],
      ['2026-12-04', '200'],
    ]);
  });

  it('settles a return that is in the same batch as its sale', async () => {
    const sale = saleEvent({ sequence: '1', saleReference: 'SALE-1' });
    const returned = returnEvent({
      sequence: '2',
      referenceEventId: sale.eventId,
      amountMinor: '500',
    });
    const command = await accept([sale, returned]);

    const outcome = await worker().processNextBatch();

    expect(outcome).toMatchObject({
      kind: 'COMPLETED',
      batchId: command.batchId,
      status: 'COMPLETED',
      applied: 2,
      pending: 0,
    });
    expect(await eventState(sale.eventId)).toMatchObject({ status: 'APPLIED' });
    expect(await eventState(returned.eventId)).toMatchObject({ status: 'APPLIED' });
    expect((await totalsRows())[0]).toMatchObject({
      sales_minor: '1250',
      returns_minor: '500',
      net_sales_minor: '750',
    });
  });

  it('leaves event types without a processor pending', async () => {
    const redeem = parsePosEvent({
      eventId: randomUUID(),
      terminalSequence: '1',
      schemaVersion: 1,
      eventType: 'giftcard_redeem',
      occurredAt: '2026-12-04T15:00:00Z',
      currencyCode: 'USD',
      amountMinor: '500',
      referenceEventId: null,
      customerId: null,
      giftCardId: 'CARD-1',
      payload: { mode: 'ONLINE' },
    });
    const command = await accept([redeem]);

    const outcome = await worker().processNextBatch();

    expect(outcome).toMatchObject({
      kind: 'COMPLETED',
      batchId: command.batchId,
      status: 'COMPLETED_WITH_PENDING',
      applied: 0,
      pending: 1,
    });

    const postings = await database.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM financial_postings`,
    );
    expect(postings.rows[0]?.count).toBe('0');
  });

  it('rejects a reused sale reference permanently without touching the first sale', async () => {
    const first = saleEvent({ sequence: '1', saleReference: 'SALE-UNIQUE' });
    const second = saleEvent({ sequence: '2', saleReference: 'SALE-UNIQUE' });
    await accept([first]);
    await worker().processNextBatch();

    await accept([second]);
    const outcome = await worker().processNextBatch();

    expect(outcome).toMatchObject({
      kind: 'FAILED_FINAL',
      errorCode: 'BUSINESS_RULE_VIOLATION',
      attempts: 1,
    });

    const counts = await database.pool.query<{ aggregates: number; postings: number }>(
      `SELECT (SELECT count(*)::int FROM sale_aggregates) AS aggregates,
              (SELECT count(*)::int FROM financial_postings) AS postings`,
    );
    expect(counts.rows[0]).toEqual({ aggregates: 1, postings: 1 });
    expect(await eventState(second.eventId)).toEqual({
      status: 'RECEIVED',
      posting_business_day: null,
    });
  });

  it('refuses to update or delete a financial posting', async () => {
    const event = saleEvent({ sequence: '1', saleReference: 'SALE-1' });
    await accept([event]);
    await worker().processNextBatch();

    await expect(
      database.pool.query('UPDATE financial_postings SET signed_amount_minor = 1'),
    ).rejects.toThrow(/append-only/);
    await expect(database.pool.query('DELETE FROM financial_postings')).rejects.toThrow(
      /append-only/,
    );

    const posting = await database.pool.query<{ signed_amount_minor: string }>(
      `SELECT signed_amount_minor::text AS signed_amount_minor FROM financial_postings`,
    );
    expect(posting.rows[0]?.signed_amount_minor).toBe('1250');
  });
});
