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
import { SalesBatchProcessor } from './sales-batch-processor.js';

/**
 * Return and void processing through the real worker and PostgreSQL (T020).
 *
 * Proven here: returns and voids that arrive before their sale are parked and resolved when the
 * sale posts, a void-before-sale nets to zero, duplicate processing has one effect, over-returns and
 * second voids never post, and unresolved/quarantined work stays visible.
 */
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const logger = createLogger({ level: 'silent', environment: 'test' });
const STORE_ID = 'STORE-RETURNS';
const TERMINAL_ID = 'TERMINAL-RETURNS';
const TIME_ZONE = 'America/New_York';

const probe = await probePostgres();

if (!probe.available) {
  console.warn(
    `PostgreSQL is not reachable at ${describeDatabaseTarget(databaseUrlFromEnvironment())}; skipping return/void integration tests (${probe.reason ?? 'unknown reason'}). Start it with "docker compose up -d postgres".`,
  );
}

const describeWithDatabase = probe.available ? describe : describe.skip;

let sequenceCounter = 0;

/** Terminal sequences are unique per terminal, so every event in a test takes the next one. */
function nextSequence(): string {
  sequenceCounter += 1;
  return String(sequenceCounter);
}

function saleEvent(options: {
  readonly sequence: string;
  readonly saleReference: string;
  readonly amountMinor?: string;
  readonly quantity?: string;
}): PosEvent {
  const amountMinor = options.amountMinor ?? '1250';

  return parsePosEvent({
    eventId: randomUUID(),
    terminalSequence: options.sequence,
    schemaVersion: 1,
    eventType: 'sale',
    occurredAt: '2026-12-04T14:58:00Z',
    currencyCode: 'USD',
    amountMinor,
    referenceEventId: null,
    customerId: null,
    giftCardId: null,
    payload: {
      saleReference: options.saleReference,
      lines: [
        {
          saleLineId: 'L1',
          sku: 'ITEM-1',
          quantity: options.quantity ?? '1',
          amountMinor,
        },
      ],
    },
  });
}

function returnEvent(options: {
  readonly sequence: string;
  readonly referenceEventId: string;
  readonly amountMinor: string;
  readonly quantity?: string;
  readonly saleLineId?: string;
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
      lines: [
        {
          saleLineId: options.saleLineId ?? 'L1',
          quantity: options.quantity ?? '1',
          amountMinor: options.amountMinor,
        },
      ],
    },
  });
}

function voidEvent(options: {
  readonly sequence: string;
  readonly referenceEventId: string;
}): PosEvent {
  return parsePosEvent({
    eventId: randomUUID(),
    terminalSequence: options.sequence,
    schemaVersion: 1,
    eventType: 'void',
    occurredAt: '2026-12-04T15:05:00Z',
    currencyCode: 'USD',
    amountMinor: null,
    referenceEventId: options.referenceEventId,
    customerId: null,
    giftCardId: null,
    payload: { reason: 'cashier mistake' },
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

describeWithDatabase('return and void processing', () => {
  let scratch: ScratchDatabase;
  let database: Database;
  let ingestion: PostgresIngestionRepository;

  beforeAll(async () => {
    scratch = await createScratchDatabase(logger);
    database = scratch.database;
    await runRepositoryMigrations(database, logger);

    await database.pool.query(
      `INSERT INTO stores (store_id, name, timezone, currency_code, status)
       VALUES ($1, 'Return store', $2, 'USD', 'ACTIVE')`,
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
    sequenceCounter = 0;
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
      reason_code: string | null;
      posting_business_day: string | null;
    }>(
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

  async function totalsRows() {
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
         FROM store_day_totals`,
    );
    return result.rows;
  }

  async function postings() {
    const result = await database.pool.query<{
      posting_type: string;
      category: string;
      signed_amount_minor: string;
      partition_sequence: string;
    }>(
      `SELECT posting_type, category, signed_amount_minor::text AS signed_amount_minor,
              partition_sequence::text AS partition_sequence
         FROM financial_postings ORDER BY partition_sequence`,
    );
    return result.rows;
  }

  it('applies a return as a compensating posting and caps the aggregate', async () => {
    const sale = saleEvent({ sequence: nextSequence(), saleReference: 'SALE-RETURN' });
    await accept([sale]);
    await worker().processNextBatch();

    const returned = returnEvent({
      sequence: nextSequence(),
      referenceEventId: sale.eventId,
      amountMinor: '500',
    });
    await accept([returned]);

    expect(await worker().processNextBatch()).toMatchObject({
      kind: 'COMPLETED',
      applied: 1,
      pending: 0,
    });

    expect(await postings()).toEqual([
      {
        posting_type: 'SALE',
        category: 'SALES',
        signed_amount_minor: '1250',
        partition_sequence: '1',
      },
      {
        posting_type: 'RETURN',
        category: 'RETURNS',
        signed_amount_minor: '-500',
        partition_sequence: '2',
      },
    ]);
    expect((await totalsRows())[0]).toMatchObject({
      sales_minor: '1250',
      returns_minor: '500',
      net_sales_minor: '750',
    });

    const aggregate = await database.pool.query<{
      returned_amount_minor: string;
      status: string;
    }>(
      `SELECT returned_amount_minor::text AS returned_amount_minor, status
         FROM sale_aggregates WHERE sale_event_id = $1`,
      [sale.eventId],
    );
    expect(aggregate.rows[0]).toEqual({
      returned_amount_minor: '500',
      status: 'PARTIALLY_RETURNED',
    });

    const line = await database.pool.query<{
      returned_quantity: string;
      returned_amount_minor: string;
    }>(
      `SELECT returned_quantity::text AS returned_quantity,
              returned_amount_minor::text AS returned_amount_minor
         FROM sale_line_aggregates WHERE sale_event_id = $1`,
      [sale.eventId],
    );
    expect(line.rows[0]).toEqual({ returned_quantity: '1', returned_amount_minor: '500' });
    expect(await eventState(returned.eventId)).toMatchObject({
      status: 'APPLIED',
      posting_business_day: '2026-12-04',
    });
  });

  it('parks a return that arrives before its sale and settles it when the sale posts', async () => {
    const sale = saleEvent({ sequence: nextSequence(), saleReference: 'SALE-LATER' });
    const returned = returnEvent({
      sequence: nextSequence(),
      referenceEventId: sale.eventId,
      amountMinor: '500',
    });

    const returnBatch = await accept([returned]);
    await worker().processNextBatch();

    expect(await batchStatus(returnBatch.batchId)).toBe('COMPLETED_WITH_PENDING');
    expect(await eventState(returned.eventId)).toEqual({
      status: 'PENDING_DEPENDENCY',
      reason_code: 'SALE_NOT_POSTED',
      posting_business_day: null,
    });

    const parked = await database.pool.query<{
      dependency_type: string;
      status: string;
    }>(`SELECT dependency_type, status FROM event_dependencies`);
    expect(parked.rows).toEqual([
      { dependency_type: 'RETURN_REQUIRES_SALE', status: 'UNRESOLVED' },
    ]);

    const visible = await database.pool.query<{ kind: string; age_seconds: string }>(
      `SELECT kind, age_seconds::text AS age_seconds FROM v_operational_exceptions
        WHERE event_id = $1`,
      [returned.eventId],
    );
    expect(visible.rows[0]?.kind).toBe('UNRESOLVED_DEPENDENCY');
    expect(Number(visible.rows[0]?.age_seconds)).toBeGreaterThan(0);

    // A different worker instance processes the sale, as after a restart.
    const saleBatch = await accept([sale]);
    await worker().processNextBatch();

    expect(await batchStatus(saleBatch.batchId)).toBe('COMPLETED');
    expect(await batchStatus(returnBatch.batchId)).toBe('COMPLETED');
    expect(await eventState(returned.eventId)).toMatchObject({
      status: 'APPLIED',
      posting_business_day: '2026-12-04',
    });

    const dependency = await database.pool.query<{ status: string }>(
      `SELECT status FROM event_dependencies`,
    );
    expect(dependency.rows).toEqual([{ status: 'RESOLVED' }]);
    expect((await totalsRows())[0]).toMatchObject({
      sales_minor: '1250',
      returns_minor: '500',
      net_sales_minor: '750',
    });
    expect((await postings()).map((row) => row.posting_type)).toEqual(['SALE', 'RETURN']);

    const stillVisible = await database.pool.query(
      `SELECT 1 FROM v_operational_exceptions WHERE event_id = $1`,
      [returned.eventId],
    );
    expect(stillVisible.rowCount).toBe(0);
  });

  it('applies a void that arrives before its sale and nets the sale to zero', async () => {
    const sale = saleEvent({ sequence: nextSequence(), saleReference: 'SALE-VOIDED' });
    const voided = voidEvent({ sequence: nextSequence(), referenceEventId: sale.eventId });

    await accept([voided]);
    await worker().processNextBatch();
    expect(await eventState(voided.eventId)).toMatchObject({
      status: 'PENDING_DEPENDENCY',
    });

    await accept([sale]);
    await worker().processNextBatch();

    expect(await eventState(voided.eventId)).toMatchObject({ status: 'APPLIED' });
    expect(await postings()).toEqual([
      {
        posting_type: 'SALE',
        category: 'SALES',
        signed_amount_minor: '1250',
        partition_sequence: '1',
      },
      {
        posting_type: 'VOID_REVERSAL',
        category: 'VOIDS',
        signed_amount_minor: '-1250',
        partition_sequence: '2',
      },
    ]);
    expect((await totalsRows())[0]).toEqual({
      sales_minor: '1250',
      returns_minor: '0',
      voids_minor: '1250',
      adjustments_minor: '0',
      net_sales_minor: '0',
    });

    const aggregate = await database.pool.query<{ status: string; is_voided: boolean }>(
      `SELECT status, is_voided FROM sale_aggregates WHERE sale_event_id = $1`,
      [sale.eventId],
    );
    expect(aggregate.rows[0]).toEqual({ status: 'VOIDED', is_voided: true });
  });

  it('creates one return effect when a settled return batch is processed again', async () => {
    const sale = saleEvent({ sequence: nextSequence(), saleReference: 'SALE-REPLAY' });
    const returned = returnEvent({
      sequence: nextSequence(),
      referenceEventId: sale.eventId,
      amountMinor: '500',
    });
    await accept([sale]);
    await worker().processNextBatch();

    const returnBatch = await accept([returned]);
    await worker().processNextBatch();

    await database.pool.query(
      `UPDATE ingestion_batches SET status = 'ACCEPTED', completed_at = NULL WHERE batch_id = $1`,
      [returnBatch.batchId],
    );
    await database.pool.query(
      `UPDATE event_processing_state SET status = 'RECEIVED', processed_at = NULL WHERE event_id = $1`,
      [returned.eventId],
    );

    expect(await worker().processNextBatch()).toMatchObject({
      kind: 'COMPLETED',
      applied: 1,
    });

    expect((await postings()).map((row) => row.posting_type)).toEqual(['SALE', 'RETURN']);
    expect((await totalsRows())[0]).toMatchObject({ returns_minor: '500', net_sales_minor: '750' });
  });

  it('rejects a return larger than the sale without creating a posting', async () => {
    const sale = saleEvent({ sequence: nextSequence(), saleReference: 'SALE-CAP' });
    await accept([sale]);
    await worker().processNextBatch();

    const overReturn = returnEvent({
      sequence: nextSequence(),
      referenceEventId: sale.eventId,
      amountMinor: '1500',
      quantity: '2',
    });
    const command = await accept([overReturn]);

    const outcome = await worker().processNextBatch();

    expect(outcome).toMatchObject({
      kind: 'COMPLETED',
      batchId: command.batchId,
      status: 'COMPLETED',
    });
    expect(await eventState(overReturn.eventId)).toEqual({
      status: 'REJECTED',
      reason_code: 'OVER_RETURN',
      posting_business_day: null,
    });
    expect((await postings()).map((row) => row.posting_type)).toEqual(['SALE']);
    expect((await totalsRows())[0]).toMatchObject({ returns_minor: '0', net_sales_minor: '1250' });
  });

  it('rejects a second void for the same sale', async () => {
    const sale = saleEvent({ sequence: nextSequence(), saleReference: 'SALE-ONE-VOID' });
    await accept([sale]);
    await worker().processNextBatch();

    const first = voidEvent({ sequence: nextSequence(), referenceEventId: sale.eventId });
    await accept([first]);
    await worker().processNextBatch();

    const second = voidEvent({ sequence: nextSequence(), referenceEventId: sale.eventId });
    await accept([second]);
    await worker().processNextBatch();

    expect(await eventState(first.eventId)).toMatchObject({ status: 'APPLIED' });
    expect(await eventState(second.eventId)).toEqual({
      status: 'REJECTED',
      reason_code: 'ALREADY_VOIDED',
      posting_business_day: null,
    });
    expect((await postings()).filter((row) => row.posting_type === 'VOID_REVERSAL')).toHaveLength(
      1,
    );
    expect((await totalsRows())[0]).toMatchObject({ voids_minor: '1250', net_sales_minor: '0' });
  });

  it('quarantines a void after a partial return and keeps it visible', async () => {
    const sale = saleEvent({ sequence: nextSequence(), saleReference: 'SALE-PARTIAL' });
    await accept([sale]);
    await worker().processNextBatch();

    const returned = returnEvent({
      sequence: nextSequence(),
      referenceEventId: sale.eventId,
      amountMinor: '500',
    });
    await accept([returned]);
    await worker().processNextBatch();

    const voided = voidEvent({ sequence: nextSequence(), referenceEventId: sale.eventId });
    await accept([voided]);
    await worker().processNextBatch();

    expect(await eventState(voided.eventId)).toEqual({
      status: 'QUARANTINED',
      reason_code: 'SALE_PARTIALLY_RETURNED',
      posting_business_day: null,
    });
    expect((await postings()).map((row) => row.posting_type)).toEqual(['SALE', 'RETURN']);
    expect((await totalsRows())[0]).toMatchObject({ voids_minor: '0', net_sales_minor: '750' });

    const visible = await database.pool.query<{ kind: string; reason_code: string }>(
      `SELECT kind, reason_code FROM v_operational_exceptions WHERE event_id = $1`,
      [voided.eventId],
    );
    expect(visible.rows).toEqual([
      { kind: 'QUARANTINED_EVENT', reason_code: 'SALE_PARTIALLY_RETURNED' },
    ]);
  });

  it('rejects a return for a line the sale does not contain', async () => {
    const sale = saleEvent({ sequence: nextSequence(), saleReference: 'SALE-UNKNOWN-LINE' });
    await accept([sale]);
    await worker().processNextBatch();

    const returned = returnEvent({
      sequence: nextSequence(),
      referenceEventId: sale.eventId,
      amountMinor: '100',
      saleLineId: 'NOT-A-LINE',
    });
    await accept([returned]);
    await worker().processNextBatch();

    expect(await eventState(returned.eventId)).toEqual({
      status: 'REJECTED',
      reason_code: 'UNKNOWN_SALE_LINE',
      posting_business_day: null,
    });
    expect((await postings()).map((row) => row.posting_type)).toEqual(['SALE']);
  });

  it('caps cumulative line quantities across several returns', async () => {
    const sale = saleEvent({
      sequence: nextSequence(),
      saleReference: 'SALE-QTY-2',
      amountMinor: '1000',
      quantity: '2',
    });
    await accept([sale]);
    await worker().processNextBatch();

    const first = returnEvent({
      sequence: nextSequence(),
      referenceEventId: sale.eventId,
      amountMinor: '500',
      quantity: '1',
    });
    await accept([first]);
    await worker().processNextBatch();

    const second = returnEvent({
      sequence: nextSequence(),
      referenceEventId: sale.eventId,
      amountMinor: '500',
      quantity: '1',
    });
    await accept([second]);
    await worker().processNextBatch();

    const third = returnEvent({
      sequence: nextSequence(),
      referenceEventId: sale.eventId,
      amountMinor: '100',
      quantity: '1',
    });
    await accept([third]);
    await worker().processNextBatch();

    expect(await eventState(first.eventId)).toMatchObject({ status: 'APPLIED' });
    expect(await eventState(second.eventId)).toMatchObject({ status: 'APPLIED' });
    expect(await eventState(third.eventId)).toEqual({
      status: 'REJECTED',
      reason_code: 'OVER_RETURN',
      posting_business_day: null,
    });

    const aggregate = await database.pool.query<{
      returned_amount_minor: string;
      status: string;
    }>(
      `SELECT returned_amount_minor::text AS returned_amount_minor, status
         FROM sale_aggregates WHERE sale_event_id = $1`,
      [sale.eventId],
    );
    expect(aggregate.rows[0]).toEqual({
      returned_amount_minor: '1000',
      status: 'FULLY_RETURNED',
    });
    expect((await totalsRows())[0]).toMatchObject({ returns_minor: '1000', net_sales_minor: '0' });
  });
});
