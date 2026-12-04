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
 * Constraint tests for the gift-card and loyalty schema (T012).
 *
 * Escrow and convergence are application logic, but the guarantees they rely on start here: a
 * lease can never authorize zero, a redemption can never debit twice for one event, and a loyalty
 * component row must be unique per customer and replica.
 */
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const logger = createLogger({ level: 'silent', environment: 'test' });

const STORE_ID = 'STORE-12';
const TERMINAL_ID = 'TERM-12-03';
const BATCH_ID = '018f0000-0000-7000-8000-000000000001';
const GIFT_EVENT_ID = '018f0000-0000-7000-8000-000000000201';
const LOYALTY_EVENT_ID = '018f0000-0000-7000-8000-000000000202';
const CARD_ID = 'CARD-0001';
const LEASE_ID = '018f0000-0000-7000-8000-000000000301';

const TABLES = [
  'gift_cards',
  'gift_card_leases',
  'gift_card_redemptions',
  'gift_card_ledger_entries',
  'loyalty_operations',
  'loyalty_counter_components',
  'loyalty_balances',
] as const;

const probe = await probePostgres();

if (!probe.available) {
  console.warn(
    `PostgreSQL is not reachable at ${describeDatabaseTarget(databaseUrlFromEnvironment())}; skipping gift-card/loyalty schema tests (${probe.reason ?? 'unknown reason'}). Start it with "docker compose up -d postgres".`,
  );
}

const describeWithDatabase = probe.available ? describe : describe.skip;

describeWithDatabase('gift-card and loyalty schema', () => {
  let scratch: ScratchDatabase;
  let database: Database;
  let firstRun: MigrationReport;

  async function createLease(overrides: { authorizedMinor?: number; status?: string } = {}) {
    await database.pool.query(
      `INSERT INTO gift_card_leases (
         lease_id, card_id, store_id, terminal_id, currency_code, authorized_minor,
         status, fencing_epoch, issued_at, expires_at, token_hash
       ) VALUES ($1, $2, $3, $4, 'USD', $5, $6, 1, now(), now() + interval '4 hours', $7)`,
      [
        randomUUID(),
        CARD_ID,
        STORE_ID,
        TERMINAL_ID,
        overrides.authorizedMinor ?? 2_500,
        overrides.status ?? 'ACTIVE',
        'a'.repeat(64),
      ],
    );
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
      [TERMINAL_ID, STORE_ID, 'b'.repeat(64)],
    );
    await database.pool.query(
      `INSERT INTO ingestion_batches (
         batch_id, terminal_id, store_id, payload_sha256, event_count, status
       ) VALUES ($1, $2, $3, $4, 2, 'ACCEPTED')`,
      [BATCH_ID, TERMINAL_ID, STORE_ID, 'c'.repeat(64)],
    );
    await database.pool.query(
      `INSERT INTO pos_events (
         event_id, terminal_id, store_id, batch_id, terminal_sequence, schema_version,
         event_type, occurred_at, currency_code, amount_minor, gift_card_id, customer_id,
         payload, payload_sha256
       ) VALUES ($1, $2, $3, $4, 1, 1, 'giftcard_redeem', now(), 'USD', 2000, $5, NULL, '{}'::jsonb, $6),
                ($7, $2, $3, $4, 2, 1, 'loyalty_earn', now(), NULL, 300, NULL, 'CUST-1', '{}'::jsonb, $6)`,
      [GIFT_EVENT_ID, TERMINAL_ID, STORE_ID, BATCH_ID, CARD_ID, 'd'.repeat(64), LOYALTY_EVENT_ID],
    );
    await database.pool.query(
      `INSERT INTO gift_cards (card_id, currency_code, balance_minor, max_offline_overdraft_minor, status)
       VALUES ($1, 'USD', 3000, 2500, 'ACTIVE')`,
      [CARD_ID],
    );
  });

  afterAll(async () => {
    await scratch.drop();
  });

  it('applies its schema migration once and creates every gift-card and loyalty table', async () => {
    expect(firstRun.applied.map((migration) => migration.version)).toEqual(
      expect.arrayContaining(['20261204120000', '20261204130000', '20261204140000']),
    );

    const secondRun = await runRepositoryMigrations(database, logger);

    expect(secondRun.applied).toEqual([]);
    expect(secondRun.alreadyApplied).toEqual(
      expect.arrayContaining(['20261204120000', '20261204130000', '20261204140000']),
    );

    for (const table of TABLES) {
      const result = await database.pool.query<{ name: string | null }>(
        'SELECT to_regclass($1)::text AS name',
        [`public.${table}`],
      );
      expect(result.rows[0]?.name).toBe(table);
    }
  });

  it('rejects a non-positive or inverted lease', async () => {
    await expect(createLease({ authorizedMinor: 0 })).rejects.toMatchObject({ code: '23514' });
    await expect(createLease({ authorizedMinor: -100 })).rejects.toMatchObject({ code: '23514' });

    const invertedLease = database.pool.query(
      `INSERT INTO gift_card_leases (
         lease_id, card_id, store_id, terminal_id, currency_code, authorized_minor,
         status, fencing_epoch, issued_at, expires_at, token_hash
       ) VALUES ($1, $2, $3, $4, 'USD', 2500, 'ACTIVE', 1, now(), now() - interval '1 hour', $5)`,
      [randomUUID(), CARD_ID, STORE_ID, TERMINAL_ID, 'e'.repeat(64)],
    );
    await expect(invertedLease).rejects.toMatchObject({ code: '23514' });
  });

  it('rejects an unknown lease status and a lease for an unregistered card', async () => {
    await expect(createLease({ status: 'DONE' })).rejects.toMatchObject({ code: '23514' });

    const unknownCard = database.pool.query(
      `INSERT INTO gift_card_leases (
         lease_id, card_id, store_id, terminal_id, currency_code, authorized_minor,
         status, fencing_epoch, issued_at, expires_at, token_hash
       ) VALUES ($1, 'CARD-MISSING', $2, $3, 'USD', 2500, 'ACTIVE', 1, now(), now() + interval '1 hour', $4)`,
      [randomUUID(), STORE_ID, TERMINAL_ID, 'f'.repeat(64)],
    );
    await expect(unknownCard).rejects.toMatchObject({ code: '23503' });
  });

  it('keeps a gift-card balance signed while rejecting negative overdraft limits and unknown states', async () => {
    // A reconciled overspend is recorded as a negative balance, not clamped to zero.
    const overdrawn = database.pool.query(
      `INSERT INTO gift_cards (card_id, currency_code, balance_minor, status)
       VALUES ('CARD-OVERDRAWN', 'USD', -500, 'OVERDRAWN')`,
    );
    await expect(overdrawn).resolves.toMatchObject({ rowCount: 1 });

    const negativeLimit = database.pool.query(
      `INSERT INTO gift_cards (card_id, currency_code, balance_minor, max_offline_overdraft_minor, status)
       VALUES ('CARD-BAD-LIMIT', 'USD', 1000, -1, 'ACTIVE')`,
    );
    await expect(negativeLimit).rejects.toMatchObject({ code: '23514' });

    const unknownStatus = database.pool.query(
      `INSERT INTO gift_cards (card_id, currency_code, balance_minor, status)
       VALUES ('CARD-BAD-STATUS', 'USD', 1000, 'OPEN')`,
    );
    await expect(unknownStatus).rejects.toMatchObject({ code: '23514' });
  });

  it('rejects a redemption with a non-positive amount, unknown mode or unknown status', async () => {
    const insertRedemption = (amountMinor: number, mode: string, status: string) =>
      database.pool.query(
        `INSERT INTO gift_card_redemptions (
           redemption_event_id, card_id, lease_id, store_id, terminal_id, currency_code,
           amount_minor, mode, status
         ) VALUES ($1, $2, NULL, $3, $4, 'USD', $5, $6, $7)`,
        [randomUUID(), CARD_ID, STORE_ID, TERMINAL_ID, amountMinor, mode, status],
      );

    await expect(insertRedemption(0, 'ONLINE', 'APPLIED')).rejects.toMatchObject({ code: '23514' });
    await expect(insertRedemption(-100, 'ONLINE', 'APPLIED')).rejects.toMatchObject({
      code: '23514',
    });
    await expect(insertRedemption(100, 'MANUAL', 'APPLIED')).rejects.toMatchObject({
      code: '23514',
    });
    await expect(insertRedemption(100, 'ONLINE', 'DONE')).rejects.toMatchObject({ code: '23514' });
  });

  it('binds each redemption to a unique source event and to an existing lease', async () => {
    const attempt = () =>
      database.pool.query(
        `INSERT INTO gift_card_redemptions (
           redemption_event_id, card_id, lease_id, store_id, terminal_id, currency_code,
           amount_minor, mode, status
         ) VALUES ($1, $2, NULL, $3, $4, 'USD', 2000, 'ONLINE', 'APPLIED')`,
        [GIFT_EVENT_ID, CARD_ID, STORE_ID, TERMINAL_ID],
      );

    await expect(attempt()).resolves.toMatchObject({ rowCount: 1 });
    // The event identity is the idempotency key: a retry cannot create a second redemption.
    await expect(attempt()).rejects.toMatchObject({ code: '23505' });

    const unknownLease = database.pool.query(
      `INSERT INTO gift_card_redemptions (
         redemption_event_id, card_id, lease_id, store_id, terminal_id, currency_code,
         amount_minor, mode, status
       ) VALUES ($1, $2, $3, $4, $5, 'USD', 500, 'OFFLINE', 'PENDING_LEASE_CLOSE')`,
      [randomUUID(), CARD_ID, LEASE_ID, STORE_ID, TERMINAL_ID],
    );
    await expect(unknownLease).rejects.toMatchObject({ code: '23503' });
  });

  it('records at most one ledger entry per source event and entry type', async () => {
    const insertEntry = (entryType: string) =>
      database.pool.query(
        `INSERT INTO gift_card_ledger_entries (
           entry_id, card_id, source_event_id, entry_type, delta_minor, currency_code
         ) VALUES ($1, $2, $3, $4, -2000, 'USD')`,
        [randomUUID(), CARD_ID, GIFT_EVENT_ID, entryType],
      );

    await expect(insertEntry('ONLINE_REDEMPTION')).resolves.toMatchObject({ rowCount: 1 });
    await expect(insertEntry('ONLINE_REDEMPTION')).rejects.toMatchObject({ code: '23505' });
    // A different entry type for the same event is a distinct effect.
    await expect(insertEntry('REVERSAL')).resolves.toMatchObject({ rowCount: 1 });
  });

  it('rejects a loyalty operation with non-positive points, an unknown type or a duplicate identity', async () => {
    const insertOperation = (options: {
      eventId?: string;
      points?: number;
      operationType?: string;
    }) =>
      database.pool.query(
        `INSERT INTO loyalty_operations (
           operation_event_id, customer_id, replica_id, operation_type, points,
           cumulative_component_after
         ) VALUES ($1, 'CUST-1', 'TERM-12-03', $2, $3, 300)`,
        [options.eventId ?? randomUUID(), options.operationType ?? 'EARN', options.points ?? 300],
      );

    await expect(insertOperation({ points: 0 })).rejects.toMatchObject({ code: '23514' });
    await expect(insertOperation({ points: -50 })).rejects.toMatchObject({ code: '23514' });
    await expect(insertOperation({ operationType: 'ADJUST' })).rejects.toMatchObject({
      code: '23514',
    });

    await expect(insertOperation({ eventId: LOYALTY_EVENT_ID })).resolves.toMatchObject({
      rowCount: 1,
    });
    await expect(insertOperation({ eventId: LOYALTY_EVENT_ID })).rejects.toMatchObject({
      code: '23505',
    });
  });

  it('keeps exactly one loyalty component per customer and replica', async () => {
    const insertComponent = (replicaId: string) =>
      database.pool.query(
        `INSERT INTO loyalty_counter_components (customer_id, replica_id, earned_component)
         VALUES ('CUST-1', $1, 300)`,
        [replicaId],
      );

    await expect(insertComponent('TERM-12-03')).resolves.toMatchObject({ rowCount: 1 });
    await expect(insertComponent('TERM-12-03')).rejects.toMatchObject({ code: '23505' });
    await expect(insertComponent('TERM-13-01')).resolves.toMatchObject({ rowCount: 1 });
  });

  it('keeps one loyalty balance row per customer and stores debt as a negative balance', async () => {
    await database.pool.query(
      `INSERT INTO loyalty_balances (customer_id, earned_total, burned_total, balance_points, has_debt)
       VALUES ('CUST-1', 500, 600, -100, TRUE)`,
    );

    const stored = await database.pool.query<{ balance_points: string; has_debt: boolean }>(
      `SELECT balance_points, has_debt FROM loyalty_balances WHERE customer_id = 'CUST-1'`,
    );
    expect(stored.rows[0]?.balance_points).toBe('-100');
    expect(stored.rows[0]?.has_debt).toBe(true);

    const duplicate = database.pool.query(
      `INSERT INTO loyalty_balances (customer_id, balance_points) VALUES ('CUST-1', 0)`,
    );
    await expect(duplicate).rejects.toMatchObject({ code: '23505' });
  });
});
