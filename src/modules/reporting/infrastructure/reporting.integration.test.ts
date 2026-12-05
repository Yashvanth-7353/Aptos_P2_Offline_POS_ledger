import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { isAppError } from '../../../shared/errors/app-error.js';
import { createLogger } from '../../../shared/logging/logger.js';
import {
  createScratchDatabase,
  databaseUrlFromEnvironment,
  describeDatabaseTarget,
  probePostgres,
  runRepositoryMigrations,
  type ScratchDatabase,
} from '../../../shared/db/testing/scratch-database.js';
import { PostgresReportingRepository } from './postgres-reporting-repository.js';

/**
 * Daily totals and adjustment reads against real PostgreSQL (T022).
 *
 * Proven here: totals come from the active projection generation per currency and never mix codes;
 * the day status, generation and committed watermark are reported; adjustments are traceable to the
 * source event, original and posting day, reason and reference posting; keyset pagination is stable
 * and bounded; unknown stores/days fail with stable codes; the adjustment index is the one the
 * planner uses; and a batch still uncommitted is invisible until it commits.
 */
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const logger = createLogger({ level: 'silent', environment: 'test' });
const STORE_ID = 'STORE-REPORT';
const TERMINAL_ID = 'TERMINAL-REPORT';
const BATCH_ID = '018f0000-0000-7000-8000-000000000201';
const SALE_EVENT_ID = '018f0000-0000-7000-8000-000000000211';
const LATE_SALE_EVENT_ID = '018f0000-0000-7000-8000-000000000212';
const LATE_RETURN_EVENT_ID = '018f0000-0000-7000-8000-000000000213';
const SALE_POSTING_ID = '018f0000-0000-7000-8000-000000000221';
const LATE_SALE_POSTING_ID = '018f0000-0000-7000-8000-000000000222';
const LATE_RETURN_POSTING_ID = '018f0000-0000-7000-8000-000000000223';
const GENERATION_ID = '018f0000-0000-7000-8000-000000000301';

const probe = await probePostgres();

if (!probe.available) {
  console.warn(
    `PostgreSQL is not reachable at ${describeDatabaseTarget(databaseUrlFromEnvironment())}; skipping reporting integration tests (${probe.reason ?? 'unknown reason'}). Start it with "docker compose up -d postgres".`,
  );
}

const describeWithDatabase = probe.available ? describe : describe.skip;

describeWithDatabase('reporting reads', () => {
  let scratch: ScratchDatabase;
  let repository: PostgresReportingRepository;

  beforeAll(async () => {
    scratch = await createScratchDatabase(logger);
    await runRepositoryMigrations(scratch.database, logger);
    await seed(scratch);
    repository = new PostgresReportingRepository(scratch.database);
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  it('reports sealed totals for each currency with status, generation and watermark', async () => {
    const totals = await repository.getDailyTotals({
      storeId: STORE_ID,
      businessDay: '2026-12-01',
    });

    expect(totals).toEqual({
      storeId: STORE_ID,
      businessDay: '2026-12-01',
      status: 'CLOSED',
      closedAt: '2026-12-02T07:00:00.000Z',
      projectionGeneration: GENERATION_ID,
      watermark: { partitionSequence: '3' },
      currencies: [
        {
          currencyCode: 'USD',
          salesMinor: '1250',
          returnsMinor: '0',
          voidsMinor: '0',
          adjustmentsMinor: '0',
          netSalesMinor: '1250',
        },
      ],
    });
  });

  it('reports late effects as a negative adjustment in the posting day', async () => {
    const totals = await repository.getDailyTotals({
      storeId: STORE_ID,
      businessDay: '2026-12-02',
    });

    expect(totals.status).toBe('OPEN');
    expect(totals.closedAt).toBeNull();
    expect(totals.currencies).toEqual([
      {
        currencyCode: 'USD',
        salesMinor: '0',
        returnsMinor: '0',
        voidsMinor: '0',
        adjustmentsMinor: '-50',
        netSalesMinor: '-50',
      },
    ]);
  });

  it('returns a zeroed bucket for a requested currency without activity', async () => {
    const totals = await repository.getDailyTotals({
      storeId: STORE_ID,
      businessDay: '2026-12-02',
      currencyCode: 'EUR',
    });

    expect(totals.currencies).toEqual([
      {
        currencyCode: 'EUR',
        salesMinor: '0',
        returnsMinor: '0',
        voidsMinor: '0',
        adjustmentsMinor: '0',
        netSalesMinor: '0',
      },
    ]);
  });

  it('fails with stable codes for an unknown day and an unknown store', async () => {
    await expect(
      repository.getDailyTotals({ storeId: STORE_ID, businessDay: '2026-12-05' }),
    ).rejects.toSatisfy(isCode('BUSINESS_DAY_NOT_FOUND'));

    await expect(
      repository.listAdjustments({
        storeId: 'STORE-MISSING',
        businessDay: '2026-12-02',
        limit: 50,
      }),
    ).rejects.toSatisfy(isCode('STORE_NOT_FOUND'));
  });

  it('lists traceable adjustments in committed order with source and reference links', async () => {
    const page = await repository.listAdjustments({
      storeId: STORE_ID,
      businessDay: '2026-12-02',
      limit: 50,
    });

    expect(page.projectionGeneration).toBe(GENERATION_ID);
    expect(page.watermark).toEqual({ partitionSequence: '3' });
    expect(page.nextCursor).toBeNull();
    expect(page.adjustments).toEqual([
      {
        postingId: LATE_SALE_POSTING_ID,
        sourceEventId: LATE_SALE_EVENT_ID,
        sourceEventType: 'sale',
        reason: 'LATE_EVENT',
        originalBusinessDay: '2026-12-01',
        postingBusinessDay: '2026-12-02',
        currencyCode: 'USD',
        signedAmountMinor: '450',
        referencePostingId: null,
        partitionSequence: '2',
        links: {
          sourceEvent: `/api/v1/pos/events/${LATE_SALE_EVENT_ID}`,
          originalDayTotals: `/api/v1/stores/${STORE_ID}/daily-totals?businessDay=2026-12-01`,
        },
      },
      {
        postingId: LATE_RETURN_POSTING_ID,
        sourceEventId: LATE_RETURN_EVENT_ID,
        sourceEventType: 'return',
        reason: 'LATE_RETURN',
        originalBusinessDay: '2026-12-01',
        postingBusinessDay: '2026-12-02',
        currencyCode: 'USD',
        signedAmountMinor: '-500',
        referencePostingId: SALE_POSTING_ID,
        partitionSequence: '3',
        links: {
          sourceEvent: `/api/v1/pos/events/${LATE_RETURN_EVENT_ID}`,
          originalDayTotals: `/api/v1/stores/${STORE_ID}/daily-totals?businessDay=2026-12-01`,
        },
      },
    ]);
  });

  it('pages with a stable keyset cursor and honours reason and currency filters', async () => {
    const first = await repository.listAdjustments({
      storeId: STORE_ID,
      businessDay: '2026-12-02',
      limit: 1,
    });

    expect(first.adjustments.map((row) => row.partitionSequence)).toEqual(['2']);
    expect(first.nextCursor).toBe('2');

    const second = await repository.listAdjustments({
      storeId: STORE_ID,
      businessDay: '2026-12-02',
      limit: 1,
      cursor: 2n,
    });

    expect(second.adjustments.map((row) => row.partitionSequence)).toEqual(['3']);
    expect(second.nextCursor).toBeNull();

    const lateReturns = await repository.listAdjustments({
      storeId: STORE_ID,
      businessDay: '2026-12-02',
      reason: 'LATE_RETURN',
      limit: 50,
    });
    expect(lateReturns.adjustments.map((row) => row.reason)).toEqual(['LATE_RETURN']);

    const otherCurrency = await repository.listAdjustments({
      storeId: STORE_ID,
      businessDay: '2026-12-02',
      currencyCode: 'EUR',
      limit: 50,
    });
    expect(otherCurrency.adjustments).toEqual([]);
  });

  it('has the adjustment index and the planner selects it', async () => {
    const indexes = await scratch.database.pool.query<{ indexname: string }>(
      "SELECT indexname FROM pg_indexes WHERE tablename = 'financial_postings'",
    );

    expect(indexes.rows.map((row) => row.indexname)).toContain(
      'idx_financial_postings_adjustments',
    );

    const plan = await scratch.database.withTransaction(async (client) => {
      await client.query('SET LOCAL enable_seqscan = off');
      const result = await client.query<{ 'QUERY PLAN': unknown }>(
        `EXPLAIN (FORMAT JSON)
         SELECT p.posting_id
           FROM financial_postings p
           JOIN pos_events e ON e.event_id = p.source_event_id
          WHERE p.store_id = $1
            AND p.posting_business_day = $2
            AND p.category = 'ADJUSTMENTS'
          ORDER BY p.partition_sequence ASC
          LIMIT 51`,
        [STORE_ID, '2026-12-02'],
      );

      return JSON.stringify(result.rows[0]?.['QUERY PLAN']);
    });

    expect(plan).toContain('idx_financial_postings_adjustments');
  });

  it('never exposes an uncommitted posting or its totals delta', async () => {
    const writer = await scratch.database.pool.connect();
    const eventId = randomUUID();
    const postingId = randomUUID();

    try {
      await writer.query('BEGIN');
      await writer.query(
        `INSERT INTO pos_events (
           event_id, terminal_id, store_id, batch_id, terminal_sequence, schema_version,
           event_type, occurred_at, currency_code, amount_minor, payload, payload_sha256
         ) VALUES ($1, $2, $3, $4, 4, 1, 'sale', '2026-12-02T18:00:00Z', 'USD', 100, '{}'::jsonb, $5)`,
        [eventId, TERMINAL_ID, STORE_ID, BATCH_ID, 'c'.repeat(64)],
      );
      await writer.query(
        `INSERT INTO financial_postings (
           posting_id, source_event_id, posting_line_key, store_id, original_business_day,
           posting_business_day, currency_code, posting_type, category, signed_amount_minor,
           partition_sequence
         ) VALUES ($1, $2, 'L1', $3, '2026-12-02', '2026-12-02', 'USD',
                   'LATE_ADJUSTMENT', 'ADJUSTMENTS', 100, 4)`,
        [postingId, eventId, STORE_ID],
      );
      await writer.query(
        `UPDATE store_day_totals
            SET adjustments_minor = 50, net_sales_minor = 50
          WHERE generation_id = $1 AND store_id = $2 AND business_day = '2026-12-02' AND currency_code = 'USD'`,
        [GENERATION_ID, STORE_ID],
      );

      const during = await repository.listAdjustments({
        storeId: STORE_ID,
        businessDay: '2026-12-02',
        limit: 50,
      });
      const totalsDuring = await repository.getDailyTotals({
        storeId: STORE_ID,
        businessDay: '2026-12-02',
      });

      expect(during.adjustments).toHaveLength(2);
      expect(totalsDuring.currencies[0]?.adjustmentsMinor).toBe('-50');

      await writer.query('COMMIT');

      const after = await repository.listAdjustments({
        storeId: STORE_ID,
        businessDay: '2026-12-02',
        limit: 50,
      });
      const totalsAfter = await repository.getDailyTotals({
        storeId: STORE_ID,
        businessDay: '2026-12-02',
      });

      expect(after.adjustments).toHaveLength(3);
      expect(after.adjustments.at(-1)?.postingId).toBe(postingId);
      expect(totalsAfter.currencies[0]?.adjustmentsMinor).toBe('50');
    } finally {
      await writer.query('ROLLBACK').catch(() => undefined);
      writer.release();
    }
  });
});

function isCode(code: string) {
  return (error: unknown): boolean => isAppError(error) && error.code === code;
}

async function seed(scratch: ScratchDatabase): Promise<void> {
  await scratch.database.withTransaction(async (client) => {
    await client.query(
      `INSERT INTO stores (store_id, name, timezone, business_day_cutoff, currency_code, status)
       VALUES ($1, 'Reporting store', 'America/New_York', '02:00', 'USD', 'ACTIVE')`,
      [STORE_ID],
    );

    await client.query(
      `INSERT INTO terminals (terminal_id, store_id, token_hash, status)
       VALUES ($1, $2, $3, 'ACTIVE')`,
      [TERMINAL_ID, STORE_ID, 'a'.repeat(64)],
    );

    await client.query(
      `INSERT INTO ingestion_batches (
         batch_id, terminal_id, store_id, payload_sha256, event_count, status
       ) VALUES ($1, $2, $3, $4, 3, 'COMPLETED')`,
      [BATCH_ID, TERMINAL_ID, STORE_ID, 'b'.repeat(64)],
    );

    const events: readonly [string, string, string][] = [
      [SALE_EVENT_ID, 'sale', '1'],
      [LATE_SALE_EVENT_ID, 'sale', '2'],
      [LATE_RETURN_EVENT_ID, 'return', '3'],
    ];

    for (const [eventId, eventType, sequence] of events) {
      await client.query(
        `INSERT INTO pos_events (
           event_id, terminal_id, store_id, batch_id, terminal_sequence, schema_version,
           event_type, occurred_at, currency_code, amount_minor, payload, payload_sha256
         ) VALUES ($1, $2, $3, $4, $5, 1, $6, '2026-12-01T18:00:00Z', 'USD', 1250, '{}'::jsonb, $7)`,
        [eventId, TERMINAL_ID, STORE_ID, BATCH_ID, sequence, eventType, 'c'.repeat(64)],
      );
    }

    await client.query(
      `INSERT INTO business_days (
         store_id, business_day, starts_at, closes_at, status, closed_at,
         unresolved_dependency_count, close_hash
       ) VALUES
         ($1, '2026-12-01', '2026-12-01T07:00:00Z', '2026-12-02T07:00:00Z', 'CLOSED',
          '2026-12-02T07:00:00Z', 0, $2),
         ($1, '2026-12-02', '2026-12-02T07:00:00Z', '2026-12-03T07:00:00Z', 'OPEN', NULL, 0, NULL)`,
      [STORE_ID, 'd'.repeat(64)],
    );

    await client.query(
      `INSERT INTO financial_postings (
         posting_id, source_event_id, posting_line_key, store_id, original_business_day,
         posting_business_day, currency_code, posting_type, category, signed_amount_minor,
         partition_sequence, reference_posting_id
       ) VALUES
         ($1, $2, 'L1', $3, '2026-12-01', '2026-12-01', 'USD', 'SALE', 'SALES', 1250, 1, NULL),
         ($6, $4, 'L1', $3, '2026-12-01', '2026-12-02', 'USD',
          'LATE_ADJUSTMENT', 'ADJUSTMENTS', 450, 2, NULL),
         ($7, $5, 'L1', $3, '2026-12-01', '2026-12-02', 'USD',
          'LATE_ADJUSTMENT', 'ADJUSTMENTS', -500, 3, $1)`,
      [
        SALE_POSTING_ID,
        SALE_EVENT_ID,
        STORE_ID,
        LATE_SALE_EVENT_ID,
        LATE_RETURN_EVENT_ID,
        LATE_SALE_POSTING_ID,
        LATE_RETURN_POSTING_ID,
      ],
    );

    await client.query(
      `INSERT INTO projection_generations (generation_id, projection_name, status)
       VALUES ($1, 'STORE_DAY_TOTALS', 'ACTIVE')`,
      [GENERATION_ID],
    );

    await client.query(
      `INSERT INTO active_projection_generation (projection_name, generation_id)
       VALUES ('STORE_DAY_TOTALS', $1)`,
      [GENERATION_ID],
    );

    await client.query(
      `INSERT INTO store_day_totals (
         generation_id, store_id, business_day, currency_code,
         sales_minor, returns_minor, voids_minor, adjustments_minor, net_sales_minor
       ) VALUES
         ($1, $2, '2026-12-01', 'USD', 1250, 0, 0, 0, 1250),
         ($1, $2, '2026-12-02', 'USD', 0, 0, 0, -50, -50)`,
      [GENERATION_ID, STORE_ID],
    );

    await client.query(
      `INSERT INTO projection_partition_offsets (projection_name, partition_key, last_committed_sequence)
       VALUES ('STORE_DAY_TOTALS', $1, 3)`,
      [STORE_ID],
    );
  });
}
