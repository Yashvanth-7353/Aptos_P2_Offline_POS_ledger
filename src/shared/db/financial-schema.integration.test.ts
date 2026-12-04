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
 * Constraint tests for the financial, sales and projection schema (T011).
 *
 * The acceptance criteria are database behaviour — posting identity, per-store ordering, money
 * type and uniqueness of totals — so every assertion runs against real PostgreSQL.
 */
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const logger = createLogger({ level: 'silent', environment: 'test' });

const STORE_ID = 'STORE-12';
const OTHER_STORE_ID = 'STORE-13';
const TERMINAL_ID = 'TERM-12-03';
const BATCH_ID = '018f0000-0000-7000-8000-000000000001';
const SALE_EVENT_ID = '018f0000-0000-7000-8000-000000000101';
const RETURN_EVENT_ID = '018f0000-0000-7000-8000-000000000102';
const BUSINESS_DAY = '2026-12-04';

const FINANCIAL_TABLES = [
  'sale_aggregates',
  'sale_line_aggregates',
  'financial_postings',
  'business_days',
  'business_day_close_records',
  'projection_generations',
  'active_projection_generation',
  'store_day_totals',
  'projection_partition_offsets',
  'projection_snapshots',
] as const;

const probe = await probePostgres();

if (!probe.available) {
  console.warn(
    `PostgreSQL is not reachable at ${describeDatabaseTarget(databaseUrlFromEnvironment())}; skipping financial-schema tests (${probe.reason ?? 'unknown reason'}). Start it with "docker compose up -d postgres".`,
  );
}

const describeWithDatabase = probe.available ? describe : describe.skip;

interface PostingOptions {
  readonly sourceEventId?: string;
  readonly lineKey?: string;
  readonly postingType?: string;
  readonly category?: string;
  readonly storeId?: string;
  readonly partitionSequence?: string;
  readonly amountMinor?: string;
  readonly originalDay?: string;
  readonly postingDay?: string;
}

describeWithDatabase('financial, sales and projection schema', () => {
  let scratch: ScratchDatabase;
  let database: Database;
  let firstRun: MigrationReport;

  async function insertPosting(options: PostingOptions = {}): Promise<void> {
    await database.pool.query(
      `INSERT INTO financial_postings (
         posting_id, source_event_id, posting_line_key, store_id, original_business_day,
         posting_business_day, currency_code, posting_type, category, signed_amount_minor,
         partition_sequence
       ) VALUES ($1, $2, $3, $4, $5, $6, 'USD', $7, $8, $9, $10)`,
      [
        randomUUID(),
        options.sourceEventId ?? SALE_EVENT_ID,
        options.lineKey ?? 'sale-total',
        options.storeId ?? STORE_ID,
        options.originalDay ?? BUSINESS_DAY,
        options.postingDay ?? BUSINESS_DAY,
        options.postingType ?? 'SALE',
        options.category ?? 'SALES',
        options.amountMinor ?? '1250',
        options.partitionSequence ?? '1',
      ],
    );
  }

  beforeAll(async () => {
    scratch = await createScratchDatabase(logger);
    database = scratch.database;
    firstRun = await runRepositoryMigrations(database, logger);

    await database.pool.query(
      `INSERT INTO stores (store_id, name, timezone, currency_code, status)
       VALUES ($1, 'Store 12', 'America/New_York', 'USD', 'ACTIVE'),
              ($2, 'Store 13', 'America/New_York', 'USD', 'ACTIVE')`,
      [STORE_ID, OTHER_STORE_ID],
    );
    await database.pool.query(
      `INSERT INTO terminals (terminal_id, store_id, token_hash, status)
       VALUES ($1, $2, $3, 'ACTIVE')`,
      [TERMINAL_ID, STORE_ID, 'a'.repeat(64)],
    );
    await database.pool.query(
      `INSERT INTO ingestion_batches (
         batch_id, terminal_id, store_id, payload_sha256, event_count, status
       ) VALUES ($1, $2, $3, $4, 2, 'ACCEPTED')`,
      [BATCH_ID, TERMINAL_ID, STORE_ID, 'b'.repeat(64)],
    );
    await database.pool.query(
      `INSERT INTO pos_events (
         event_id, terminal_id, store_id, batch_id, terminal_sequence, schema_version,
         event_type, occurred_at, currency_code, amount_minor, payload, payload_sha256
       ) VALUES ($1, $2, $3, $4, 1, 1, 'sale', now(), 'USD', 1250, '{}'::jsonb, $5),
                ($6, $2, $3, $4, 2, 1, 'return', now(), 'USD', 250, '{}'::jsonb, $5)`,
      [SALE_EVENT_ID, TERMINAL_ID, STORE_ID, BATCH_ID, 'c'.repeat(64), RETURN_EVENT_ID],
    );
    await database.pool.query(
      `INSERT INTO sale_aggregates (
         sale_event_id, sale_reference, store_id, currency_code, original_business_day,
         sale_amount_minor, status
       ) VALUES ($1, 'SALE-5001', $2, 'USD', $3, 1250, 'OPEN')`,
      [SALE_EVENT_ID, STORE_ID, BUSINESS_DAY],
    );
    await database.pool.query(
      `INSERT INTO sale_line_aggregates (sale_event_id, sale_line_id, sold_quantity, sold_amount_minor)
       VALUES ($1, 'L1', 5, 1250)`,
      [SALE_EVENT_ID],
    );
    await database.pool.query(
      `INSERT INTO business_days (store_id, business_day, starts_at, closes_at, status)
       VALUES ($1, $2, '2026-12-04T07:00:00Z', '2026-12-05T07:00:00Z', 'OPEN')`,
      [STORE_ID, BUSINESS_DAY],
    );
  });

  afterAll(async () => {
    await scratch.drop();
  });

  it('applies its schema migration once and creates every financial table', async () => {
    expect(firstRun.applied.map((migration) => migration.version)).toEqual(
      expect.arrayContaining(['20261204120000', '20261204130000']),
    );

    const secondRun = await runRepositoryMigrations(database, logger);

    expect(secondRun.applied).toEqual([]);
    expect(secondRun.alreadyApplied).toEqual(
      expect.arrayContaining(['20261204120000', '20261204130000']),
    );

    for (const table of FINANCIAL_TABLES) {
      const result = await database.pool.query<{ name: string | null }>(
        'SELECT to_regclass($1)::text AS name',
        [`public.${table}`],
      );
      expect(result.rows[0]?.name).toBe(table);
    }
  });

  it('links every posting to an accepted source event', async () => {
    const orphanPosting = insertPosting({ sourceEventId: randomUUID(), partitionSequence: '900' });

    await expect(orphanPosting).rejects.toMatchObject({ code: '23503' });
  });

  it('requires both business days and never posts before the original day', async () => {
    const missingOriginalDay = database.pool.query(
      `INSERT INTO financial_postings (
         posting_id, source_event_id, posting_line_key, store_id, original_business_day,
         posting_business_day, currency_code, posting_type, category, signed_amount_minor,
         partition_sequence
       ) VALUES ($1, $2, 'missing-day', $3, NULL, $4, 'USD', 'SALE', 'SALES', 1250, 901)`,
      [randomUUID(), SALE_EVENT_ID, STORE_ID, BUSINESS_DAY],
    );
    await expect(missingOriginalDay).rejects.toMatchObject({ code: '23502' });

    const backwardsPosting = insertPosting({
      lineKey: 'backwards',
      originalDay: '2026-12-05',
      postingDay: '2026-12-04',
      partitionSequence: '902',
    });
    await expect(backwardsPosting).rejects.toMatchObject({ code: '23514' });
  });

  it('rejects a second posting for the same event line and posting type', async () => {
    await insertPosting({ lineKey: 'idempotent-line', partitionSequence: '100' });

    const duplicate = insertPosting({ lineKey: 'idempotent-line', partitionSequence: '101' });

    await expect(duplicate).rejects.toMatchObject({ code: '23505' });
  });

  it('rejects a reused per-store partition sequence and allows it in another store', async () => {
    await insertPosting({ lineKey: 'sequence-owner', partitionSequence: '200' });

    await expect(
      insertPosting({ lineKey: 'sequence-clash', partitionSequence: '200' }),
    ).rejects.toMatchObject({ code: '23505' });

    // The sequence is per store, so the same number is valid for a different store.
    await expect(
      insertPosting({
        lineKey: 'sequence-owner-other-store',
        storeId: OTHER_STORE_ID,
        partitionSequence: '200',
      }),
    ).resolves.toBeUndefined();
  });

  it('stores money as exact bigint minor units', async () => {
    const largeAmount = '9007199254740993';
    await insertPosting({
      lineKey: 'bigint-line',
      partitionSequence: '300',
      amountMinor: largeAmount,
    });

    const stored = await database.pool.query<{ signed_amount_minor: string }>(
      `SELECT signed_amount_minor FROM financial_postings WHERE posting_line_key = 'bigint-line'`,
    );
    // node-postgres returns int8 as a string precisely so it never passes through a JS number.
    expect(stored.rows[0]?.signed_amount_minor).toBe(largeAmount);

    const moneyColumns = await database.pool.query<{ table_name: string; data_type: string }>(
      `SELECT table_name, data_type FROM information_schema.columns
       WHERE table_schema = 'public'
         AND (
           (table_name = 'financial_postings' AND column_name IN ('signed_amount_minor', 'partition_sequence'))
           OR (table_name = 'sale_aggregates' AND column_name IN ('sale_amount_minor', 'returned_amount_minor'))
           OR (table_name = 'sale_line_aggregates' AND column_name IN ('sold_amount_minor', 'returned_amount_minor'))
           OR (table_name = 'store_day_totals' AND column_name IN ('sales_minor', 'returns_minor', 'voids_minor', 'adjustments_minor', 'net_sales_minor'))
         )`,
    );

    expect(moneyColumns.rows.length).toBe(11);
    expect(moneyColumns.rows.every((column) => column.data_type === 'bigint')).toBe(true);
  });

  it('rejects a return larger than the sold quantity or amount', async () => {
    const overReturnedQuantity = database.pool.query(
      `UPDATE sale_line_aggregates SET returned_quantity = sold_quantity + 1
       WHERE sale_event_id = $1 AND sale_line_id = 'L1'`,
      [SALE_EVENT_ID],
    );
    await expect(overReturnedQuantity).rejects.toMatchObject({ code: '23514' });

    const overReturnedAmount = database.pool.query(
      `UPDATE sale_line_aggregates SET returned_amount_minor = sold_amount_minor + 1
       WHERE sale_event_id = $1 AND sale_line_id = 'L1'`,
      [SALE_EVENT_ID],
    );
    await expect(overReturnedAmount).rejects.toMatchObject({ code: '23514' });
  });

  it('rejects a negative sale amount and an unknown sale status', async () => {
    const negativeSale = database.pool.query(
      `INSERT INTO sale_aggregates (
         sale_event_id, sale_reference, store_id, currency_code, original_business_day,
         sale_amount_minor, status
       ) VALUES ($1, 'SALE-NEGATIVE', $2, 'USD', $3, -1, 'OPEN')`,
      [RETURN_EVENT_ID, STORE_ID, BUSINESS_DAY],
    );
    await expect(negativeSale).rejects.toMatchObject({ code: '23514' });

    const unknownStatus = database.pool.query(
      `INSERT INTO sale_aggregates (
         sale_event_id, sale_reference, store_id, currency_code, original_business_day,
         sale_amount_minor, status
       ) VALUES ($1, 'SALE-UNKNOWN', $2, 'USD', $3, 100, 'DONE')`,
      [RETURN_EVENT_ID, STORE_ID, BUSINESS_DAY],
    );
    await expect(unknownStatus).rejects.toMatchObject({ code: '23514' });
  });

  it('requires a business day to end after it starts', async () => {
    const invertedDay = database.pool.query(
      `INSERT INTO business_days (store_id, business_day, starts_at, closes_at, status)
       VALUES ($1, '2026-12-06', '2026-12-07T07:00:00Z', '2026-12-07T07:00:00Z', 'OPEN')`,
      [STORE_ID],
    );

    await expect(invertedDay).rejects.toMatchObject({ code: '23514' });
  });

  it('allows one close record per store and business day, and only for an existing day', async () => {
    const closeRecord = (day: string) =>
      database.pool.query(
        `INSERT INTO business_day_close_records (
           close_id, store_id, business_day, closed_at, totals_snapshot, totals_sha256
         ) VALUES ($1, $2, $3, now(), '{}'::jsonb, $4)`,
        [randomUUID(), STORE_ID, day, 'd'.repeat(64)],
      );

    await expect(closeRecord(BUSINESS_DAY)).resolves.toMatchObject({ rowCount: 1 });
    await expect(closeRecord(BUSINESS_DAY)).rejects.toMatchObject({ code: '23505' });
    await expect(closeRecord('2026-12-31')).rejects.toMatchObject({ code: '23503' });
  });

  it('keeps store-day totals unique per generation, store, business day and currency', async () => {
    const generationId = randomUUID();
    await database.pool.query(
      `INSERT INTO projection_generations (generation_id, projection_name, status)
       VALUES ($1, 'store_day_totals', 'ACTIVE')`,
      [generationId],
    );

    const insertTotals = () =>
      database.pool.query(
        `INSERT INTO store_day_totals (
           generation_id, store_id, business_day, currency_code, sales_minor, net_sales_minor
         ) VALUES ($1, $2, $3, 'USD', 1000, 1000)`,
        [generationId, STORE_ID, BUSINESS_DAY],
      );

    await expect(insertTotals()).resolves.toMatchObject({ rowCount: 1 });
    await expect(insertTotals()).rejects.toMatchObject({ code: '23505' });
  });

  it('rejects an active generation pointer to a generation that does not exist', async () => {
    const pointer = database.pool.query(
      `INSERT INTO active_projection_generation (projection_name, generation_id)
       VALUES ('store_day_totals', $1)`,
      [randomUUID()],
    );

    await expect(pointer).rejects.toMatchObject({ code: '23503' });
  });

  it('rejects duplicate snapshot metadata for one committed sequence', async () => {
    const insertSnapshot = () =>
      database.pool.query(
        `INSERT INTO projection_snapshots (
           snapshot_id, projection_name, partition_key, last_committed_sequence,
           projection_schema_version, projection_code_version, snapshot_payload, snapshot_sha256
         ) VALUES ($1, 'store_day_totals', $2, 42, 1, 'abc123', '{}'::jsonb, $3)`,
        [randomUUID(), STORE_ID, 'e'.repeat(64)],
      );

    await expect(insertSnapshot()).resolves.toMatchObject({ rowCount: 1 });
    await expect(insertSnapshot()).rejects.toMatchObject({ code: '23505' });
  });

  it('rejects an unknown projection generation status', async () => {
    const insert = database.pool.query(
      `INSERT INTO projection_generations (generation_id, projection_name, status)
       VALUES ($1, 'store_day_totals', 'DONE')`,
      [randomUUID()],
    );

    await expect(insert).rejects.toMatchObject({ code: '23514' });
  });
});
