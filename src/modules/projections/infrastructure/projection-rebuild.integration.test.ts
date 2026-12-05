import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createLogger } from '../../../shared/logging/logger.js';
import {
  createScratchDatabase,
  databaseUrlFromEnvironment,
  describeDatabaseTarget,
  probePostgres,
  runRepositoryMigrations,
  type ScratchDatabase,
} from '../../../shared/db/testing/scratch-database.js';
import { PostgresProjectionRebuildRepository } from './postgres-projection-rebuild-repository.js';

/**
 * Shadow-generation rebuild of store-day totals against real PostgreSQL (T027).
 *
 * Proven here: totals are rebuilt from immutable postings with the documented bucket semantics;
 * a rebuild hashes its canonical rows and publishes them; rebuilding an unchanged source produces
 * the same SHA-256 and retires the old generation; and a mismatched rebuild fails without changing
 * the active generation or its rows.
 */
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const logger = createLogger({ level: 'silent', environment: 'test' });
const STORE_S1 = 'STORE-S1';
const STORE_S2 = 'STORE-S2';
const BATCH_S1 = '018f0000-0000-7000-8000-000000002001';
const BATCH_S2 = '018f0000-0000-7000-8000-000000002002';

const probe = await probePostgres();

if (!probe.available) {
  console.warn(
    `PostgreSQL is not reachable at ${describeDatabaseTarget(databaseUrlFromEnvironment())}; skipping projection rebuild tests (${probe.reason ?? 'unknown reason'}). Start it with "docker compose up -d postgres".`,
  );
}

const describeRebuild = probe.available ? describe : describe.skip;

describeRebuild('store-day totals rebuild', () => {
  let scratch: ScratchDatabase;
  let repository: PostgresProjectionRebuildRepository;
  let firstGeneration: string;

  beforeAll(async () => {
    scratch = await createScratchDatabase(logger);
    await runRepositoryMigrations(scratch.database, logger);
    await seed(scratch);
    repository = new PostgresProjectionRebuildRepository(scratch.database);
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  it('publishes a generation rebuilt from postings with the documented buckets', async () => {
    const result = await repository.rebuildStoreDayTotals();
    firstGeneration = result.generationId;

    expect(result).toMatchObject({
      status: 'ACTIVE',
      rowCount: 3,
      previousContentSha256: null,
      sourceWatermarks: { [STORE_S1]: '3', [STORE_S2]: '1' },
    });
    expect(result.contentSha256).toMatch(/^[0-9a-f]{64}$/);

    const rows = await totals(firstGeneration);
    const s1DayOne = rows.find(
      (row) => row.store_id === STORE_S1 && row.business_day === '2026-12-01',
    );
    const s1DayTwo = rows.find(
      (row) => row.store_id === STORE_S1 && row.business_day === '2026-12-02',
    );
    const s2DayOne = rows.find((row) => row.store_id === STORE_S2);

    expect(s1DayOne).toMatchObject({
      sales_minor: '1250',
      returns_minor: '500',
      voids_minor: '0',
      adjustments_minor: '0',
      net_sales_minor: '750',
    });
    expect(s1DayTwo).toMatchObject({
      sales_minor: '0',
      returns_minor: '0',
      adjustments_minor: '-50',
      net_sales_minor: '-50',
    });
    expect(s2DayOne).toMatchObject({
      currency_code: 'EUR',
      sales_minor: '999',
      net_sales_minor: '999',
    });

    expect((await activeGeneration())?.generation_id).toBe(firstGeneration);
    expect(await statusOf(firstGeneration)).toBe('ACTIVE');
  });

  it('rebuilds an unchanged source to the same hash and retires the previous generation', async () => {
    const result = await repository.rebuildStoreDayTotals();

    expect(result.contentSha256).toBe((await hashOf(firstGeneration)) ?? 'missing-previous-hash');
    expect(result.previousContentSha256).toBe(result.contentSha256);
    expect(result.generationId).not.toBe(firstGeneration);

    expect((await activeGeneration())?.generation_id).toBe(result.generationId);
    expect(await statusOf(firstGeneration)).toBe('RETIRED');
    expect(await statusOf(result.generationId)).toBe('ACTIVE');

    const status = await repository.getBuildStatus();
    expect(status).toMatchObject({
      activeGenerationId: result.generationId,
      latestGenerationId: result.generationId,
      status: 'ACTIVE',
      rowCount: 3,
      contentSha256: result.contentSha256,
    });
    expect((await totals(result.generationId)).length).toBe(3);
  });

  it('keeps the active generation when the rebuilt hash does not match', async () => {
    const before = await activeGeneration();

    await scratch.database.pool.query(
      `UPDATE store_day_totals
          SET sales_minor = sales_minor + 1, net_sales_minor = net_sales_minor + 1
        WHERE generation_id = $1 AND store_id = $2 AND business_day = '2026-12-01'`,
      [before?.generation_id, STORE_S1],
    );

    await expect(repository.rebuildStoreDayTotals()).rejects.toMatchObject({
      code: 'BUSINESS_RULE_VIOLATION',
    });

    expect((await activeGeneration())?.generation_id).toBe(before?.generation_id);

    const status = await repository.getBuildStatus();
    expect(status).toMatchObject({
      activeGenerationId: before?.generation_id,
      status: 'FAILED',
      rowCount: 0,
    });
    expect(status.latestGenerationId).not.toBe(before?.generation_id);

    const activeRows = await totals(before?.generation_id);
    const corrupted = activeRows.find(
      (row) => row.store_id === STORE_S1 && row.business_day === '2026-12-01',
    );
    expect(corrupted?.sales_minor).toBe('1251');
  });

  async function totals(generationId: string | undefined) {
    const result = await scratch.database.pool.query<{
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
        WHERE generation_id = $1
        ORDER BY store_id, business_day, currency_code`,
      [generationId],
    );

    return result.rows;
  }

  async function activeGeneration(): Promise<{ generation_id: string } | undefined> {
    const result = await scratch.database.pool.query<{ generation_id: string }>(
      'SELECT generation_id FROM active_projection_generation WHERE projection_name = $1',
      ['STORE_DAY_TOTALS'],
    );

    return result.rows[0];
  }

  async function statusOf(generationId: string): Promise<string | undefined> {
    const result = await scratch.database.pool.query<{ status: string }>(
      'SELECT status FROM projection_generations WHERE generation_id = $1',
      [generationId],
    );

    return result.rows[0]?.status;
  }

  async function hashOf(generationId: string | undefined): Promise<string | null> {
    const result = await scratch.database.pool.query<{ content_sha256: string | null }>(
      'SELECT content_sha256 FROM projection_generations WHERE generation_id = $1',
      [generationId],
    );

    return result.rows[0]?.content_sha256 ?? null;
  }
});

type Queryable = Parameters<Parameters<ScratchDatabase['database']['withTransaction']>[0]>[0];

const HASH_ALPHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const HASH_BETA = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

async function seed(scratch: ScratchDatabase): Promise<void> {
  await scratch.database.withTransaction(async (client: Queryable) => {
    await client.query(
      `INSERT INTO stores (store_id, name, timezone, business_day_cutoff, currency_code, status)
       VALUES ($1, 'Store one', 'America/New_York', '02:00', 'USD', 'ACTIVE'),
              ($2, 'Store two', 'Europe/Berlin', '02:00', 'EUR', 'ACTIVE')`,
      [STORE_S1, STORE_S2],
    );
    await client.query(
      `INSERT INTO terminals (terminal_id, store_id, token_hash, status)
       VALUES ('TERMINAL-S1', $1, $2, 'ACTIVE'), ('TERMINAL-S2', $3, $4, 'ACTIVE')`,
      [STORE_S1, HASH_ALPHA, STORE_S2, HASH_BETA],
    );
    await client.query(
      `INSERT INTO ingestion_batches (
         batch_id, terminal_id, store_id, payload_sha256, event_count, status
       ) VALUES ($1, 'TERMINAL-S1', $2, $3, 3, 'COMPLETED'),
              ($4, 'TERMINAL-S2', $5, $6, 1, 'COMPLETED')`,
      [BATCH_S1, STORE_S1, HASH_ALPHA, BATCH_S2, STORE_S2, HASH_BETA],
    );

    await insertPosting(
      client,
      '018f0000-0000-7000-8000-000000002201',
      '018f0000-0000-7000-8000-000000002101',
      'SALE',
      'SALES',
      '1250',
      '1',
      STORE_S1,
      'USD',
      '2026-12-01',
      '2026-12-01',
    );
    await insertPosting(
      client,
      '018f0000-0000-7000-8000-000000002202',
      '018f0000-0000-7000-8000-000000002102',
      'RETURN',
      'RETURNS',
      '-500',
      '2',
      STORE_S1,
      'USD',
      '2026-12-01',
      '2026-12-01',
    );
    await insertPosting(
      client,
      '018f0000-0000-7000-8000-000000002203',
      '018f0000-0000-7000-8000-000000002103',
      'LATE_ADJUSTMENT',
      'ADJUSTMENTS',
      '-50',
      '3',
      STORE_S1,
      'USD',
      '2026-12-01',
      '2026-12-02',
    );
    await insertPosting(
      client,
      '018f0000-0000-7000-8000-000000002204',
      '018f0000-0000-7000-8000-000000002104',
      'SALE',
      'SALES',
      '999',
      '1',
      STORE_S2,
      'EUR',
      '2026-12-01',
      '2026-12-01',
    );
  });
}

async function insertPosting(
  client: Queryable,
  postingId: string,
  sourceEventId: string,
  postingType: string,
  category: string,
  signedAmountMinor: string,
  partitionSequence: string,
  storeId: string,
  currencyCode: string,
  originalDay: string,
  postingDay: string,
): Promise<void> {
  const eventId = `018f0000-0000-7000-8000-${sourceEventId.slice(-12)}`;
  const terminalId = storeId === STORE_S1 ? 'TERMINAL-S1' : 'TERMINAL-S2';
  const sequence = Number(sourceEventId.slice(-12));

  await client.query(
    `INSERT INTO pos_events (
       event_id, terminal_id, store_id, batch_id, terminal_sequence, schema_version,
       event_type, occurred_at, currency_code, amount_minor, payload, payload_sha256
     ) VALUES ($1, $2, $3, $4, $5::int, 1, 'sale', '2026-12-01T15:00:00Z', $6, 0, '{}'::jsonb, $7)
     ON CONFLICT (event_id) DO NOTHING`,
    [
      eventId,
      terminalId,
      storeId,
      storeId === STORE_S1 ? BATCH_S1 : BATCH_S2,
      String(sequence),
      currencyCode,
      HASH_ALPHA,
    ],
  );
  await client.query(
    `INSERT INTO event_processing_state (event_id, status) VALUES ($1, 'APPLIED')
     ON CONFLICT (event_id) DO UPDATE SET status = 'APPLIED'`,
    [eventId],
  );

  await client.query(
    `INSERT INTO financial_postings (
       posting_id, source_event_id, posting_line_key, store_id, original_business_day,
       posting_business_day, currency_code, posting_type, category, signed_amount_minor,
       partition_sequence
     ) VALUES ($1, $2, 'line-1', $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      postingId,
      eventId,
      storeId,
      originalDay,
      postingDay,
      currencyCode,
      postingType,
      category,
      signedAmountMinor,
      partitionSequence,
    ],
  );
}
