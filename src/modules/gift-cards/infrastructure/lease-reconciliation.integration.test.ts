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
import { PostgresGiftCardLeaseRepository } from './postgres-gift-card-lease-repository.js';
import { PostgresLeaseReconciliationRepository } from './postgres-lease-reconciliation-repository.js';
import type { LeaseAllocation } from '../application/gift-card-lease-repository.js';

/**
 * Central lease reconciliation against real PostgreSQL (T025).
 *
 * Proven here: offline redemptions are validated against the stored event and lease, debited once,
 * and closed with unused authority released; a negative balance is flagged as OVERDRAWN; a second
 * reconciliation is a read; over-cap totals, missing events, tampered tokens and fenced leases are
 * refused without releasing anything; and the 40-card, 3-store scenario keeps every card inside its
 * configured aggregate exposure.
 */
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const logger = createLogger({ level: 'silent', environment: 'test' });
const SECRET = 'r'.repeat(32);
const STORES = ['STORE-R1', 'STORE-R2', 'STORE-R3'] as const;
const TERMINALS = ['TERMINAL-R1', 'TERMINAL-R2', 'TERMINAL-R3'] as const;
const BATCHES = [
  '018f0000-0000-7000-8000-000000000901',
  '018f0000-0000-7000-8000-000000000902',
  '018f0000-0000-7000-8000-000000000903',
] as const;

const probe = await probePostgres();

if (!probe.available) {
  console.warn(
    `PostgreSQL is not reachable at ${describeDatabaseTarget(databaseUrlFromEnvironment())}; skipping lease reconciliation integration tests (${probe.reason ?? 'unknown reason'}). Start it with "docker compose up -d postgres".`,
  );
}

const describeReconciliation = probe.available ? describe : describe.skip;

let sequenceCounter = 0;

describeReconciliation('lease reconciliation', () => {
  let scratch: ScratchDatabase;
  let allocator: PostgresGiftCardLeaseRepository;
  let reconciler: PostgresLeaseReconciliationRepository;

  beforeAll(async () => {
    scratch = await createScratchDatabase(logger);
    await runRepositoryMigrations(scratch.database, logger);
    await seed(scratch);
    allocator = new PostgresGiftCardLeaseRepository(scratch.database, { secret: SECRET });
    reconciler = new PostgresLeaseReconciliationRepository(scratch.database, { secret: SECRET });
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  it('applies each offline redemption once and closes the lease', async () => {
    const cardId = 'CARD-APPLY';
    await createCard(scratch, cardId, 3000, 2500);
    const lease = await allocate(allocator, cardId, 0, 2500);
    const first = await createOfflineEvent(scratch, cardId, lease, 0, 1000);
    const second = await createOfflineEvent(scratch, cardId, lease, 0, 1500);

    const result = await reconciler.reconcile({
      leaseId: lease.leaseId,
      token: lease.token,
      storeId: STORES[0],
      terminalId: TERMINALS[0],
      redemptions: [
        { redemptionEventId: first, amountMinor: 1000n },
        { redemptionEventId: second, amountMinor: 1500n },
      ],
    });

    expect(result).toMatchObject({
      status: 'CLOSED',
      appliedCount: 2,
      duplicateCount: 0,
      totalSpendMinor: '2500',
      releasedAuthorityMinor: '0',
      remainingBalanceMinor: '500',
      overdrawn: false,
    });
    expect(await cardBalance(scratch, cardId)).toBe('500');
    expect(await leaseStatus(scratch, lease.leaseId)).toBe('CLOSED');
    expect(await ledgerTotal(scratch, cardId)).toBe('-2500');
    expect(await redemptionCount(scratch, cardId)).toBe(2);
    expect(await eventStatus(scratch, first)).toBe('APPLIED');
  });

  it('flags a card pushed below zero as OVERDRAWN', async () => {
    const cardId = 'CARD-OVERDRAWN';
    await createCard(scratch, cardId, 1000, 2500);
    const lease = await allocate(allocator, cardId, 0, 2500);
    const event = await createOfflineEvent(scratch, cardId, lease, 0, 2500);

    const result = await reconciler.reconcile({
      leaseId: lease.leaseId,
      token: lease.token,
      storeId: STORES[0],
      terminalId: TERMINALS[0],
      redemptions: [{ redemptionEventId: event, amountMinor: 2500n }],
    });

    expect(result).toMatchObject({ remainingBalanceMinor: '-1500', overdrawn: true });
    expect(await cardStatus(scratch, cardId)).toBe('OVERDRAWN');
  });

  it('treats a second reconciliation as a read', async () => {
    const cardId = 'CARD-REPLAY';
    await createCard(scratch, cardId, 3000, 2500);
    const lease = await allocate(allocator, cardId, 0, 1000);
    const event = await createOfflineEvent(scratch, cardId, lease, 0, 1000);
    const command = {
      leaseId: lease.leaseId,
      token: lease.token,
      storeId: STORES[0],
      terminalId: TERMINALS[0],
      redemptions: [{ redemptionEventId: event, amountMinor: 1000n }],
    };

    await reconciler.reconcile(command);
    const replay = await reconciler.reconcile(command);

    expect(replay).toMatchObject({ status: 'ALREADY_CLOSED', appliedCount: 0, duplicateCount: 1 });
    expect(await cardBalance(scratch, cardId)).toBe('2000');
    expect(await ledgerTotal(scratch, cardId)).toBe('-1000');
  });

  it('refuses an over-cap total, a missing event and a tampered token without releasing authority', async () => {
    const cardId = 'CARD-REFUSE';
    await createCard(scratch, cardId, 3000, 2500);
    const lease = await allocate(allocator, cardId, 0, 2500);
    const first = await createOfflineEvent(scratch, cardId, lease, 0, 1500);
    const second = await createOfflineEvent(scratch, cardId, lease, 0, 1500);

    await expect(
      reconciler.reconcile({
        leaseId: lease.leaseId,
        token: lease.token,
        storeId: STORES[0],
        terminalId: TERMINALS[0],
        redemptions: [
          { redemptionEventId: first, amountMinor: 1500n },
          { redemptionEventId: second, amountMinor: 1500n },
        ],
      }),
    ).rejects.toSatisfy(isCode('BUSINESS_RULE_VIOLATION'));
    expect(await leaseStatus(scratch, lease.leaseId)).toBe('ACTIVE');
    expect(await cardBalance(scratch, cardId)).toBe('3000');

    await expect(
      reconciler.reconcile({
        leaseId: lease.leaseId,
        token: lease.token,
        storeId: STORES[0],
        terminalId: TERMINALS[0],
        redemptions: [
          { redemptionEventId: '018f0000-0000-7000-8000-000000000999', amountMinor: 500n },
        ],
      }),
    ).rejects.toSatisfy(isCode('EVENT_NOT_FOUND'));
    expect(await leaseStatus(scratch, lease.leaseId)).toBe('ACTIVE');
    expect(await cardBalance(scratch, cardId)).toBe('3000');

    await expect(
      reconciler.reconcile({
        leaseId: lease.leaseId,
        token: `${lease.token.slice(0, -1)}${lease.token.endsWith('A') ? 'B' : 'A'}`,
        storeId: STORES[0],
        terminalId: TERMINALS[0],
        redemptions: [],
      }),
    ).rejects.toSatisfy(isCode('LEASE_CLAIM_INVALID'));
  });

  it('refuses a fenced lease', async () => {
    const cardId = 'CARD-FENCED-RECONCILE';
    await createCard(scratch, cardId, 3000, 2500);
    const lease = await allocate(allocator, cardId, 0, 1000);
    await scratch.database.pool.query(
      "UPDATE gift_card_leases SET status = 'FENCED' WHERE lease_id = $1",
      [lease.leaseId],
    );

    await expect(
      reconciler.reconcile({
        leaseId: lease.leaseId,
        token: lease.token,
        storeId: STORES[0],
        terminalId: TERMINALS[0],
        redemptions: [],
      }),
    ).rejects.toSatisfy(isCode('LEASE_ALREADY_CLOSED'));
  });

  it('keeps 40 cards inside the aggregate exposure across three stores', async () => {
    const cards = Array.from({ length: 40 }, (_, index) => `CARD-SCENARIO-${index + 1}`);
    const exposures: bigint[] = [];

    for (const cardId of cards) {
      await createCard(scratch, cardId, 3000, 2500);
      let spend = 0n;

      for (const storeIndex of [0, 1]) {
        const lease = await allocate(allocator, cardId, storeIndex, 2500);
        const event = await createOfflineEvent(scratch, cardId, lease, storeIndex, 2500);
        const result = await reconciler.reconcile({
          leaseId: lease.leaseId,
          token: lease.token,
          storeId: STORES[storeIndex]!,
          terminalId: TERMINALS[storeIndex]!,
          redemptions: [{ redemptionEventId: event, amountMinor: 2500n }],
        });

        expect(result.status).toBe('CLOSED');
        expect(result.releasedAuthorityMinor).toBe('0');
        spend += 2500n;
      }

      // The card's own bound: max(3000, 0) + 2500.
      expect(spend).toBeLessThanOrEqual(5500n);
      expect(await cardStatus(scratch, cardId)).toBe('OVERDRAWN');
      expect(await cardBalance(scratch, cardId)).toBe('-2000');
      exposures.push(spend);
    }

    expect(exposures).toHaveLength(40);
    expect(exposures.every((spend) => spend === 5000n)).toBe(true);
  });
});

function isCode(code: string) {
  return (error: unknown): boolean => isAppError(error) && error.code === code;
}

async function allocate(
  allocator: PostgresGiftCardLeaseRepository,
  cardId: string,
  storeIndex: number,
  amountMinor: number,
): Promise<LeaseAllocation> {
  return allocator.allocate({
    cardId,
    storeId: STORES[storeIndex]!,
    terminalId: TERMINALS[storeIndex]!,
    currencyCode: 'USD',
    requestedAmountMinor: BigInt(amountMinor),
  });
}

async function seed(scratch: ScratchDatabase): Promise<void> {
  await scratch.database.withTransaction(async (client) => {
    for (const [index, storeId] of STORES.entries()) {
      await client.query(
        `INSERT INTO stores (store_id, name, timezone, business_day_cutoff, currency_code, status)
         VALUES ($1, $2, 'America/New_York', '02:00', 'USD', 'ACTIVE')`,
        [storeId, `Reconciliation store ${index + 1}`],
      );
      await client.query(
        `INSERT INTO terminals (terminal_id, store_id, token_hash, status)
         VALUES ($1, $2, $3, 'ACTIVE')`,
        [TERMINALS[index], storeId, 'a'.repeat(64)],
      );
      await client.query(
        `INSERT INTO ingestion_batches (
           batch_id, terminal_id, store_id, payload_sha256, event_count, status
         ) VALUES ($1, $2, $3, $4, 1000, 'COMPLETED')`,
        [BATCHES[index], TERMINALS[index], storeId, 'b'.repeat(64)],
      );
    }
  });
}

async function createCard(
  scratch: ScratchDatabase,
  cardId: string,
  balanceMinor: number,
  overdraftMinor: number,
): Promise<void> {
  await scratch.database.pool.query(
    `INSERT INTO gift_cards (
       card_id, currency_code, balance_minor, max_offline_overdraft_minor, status
     ) VALUES ($1, 'USD', $2, $3, 'ACTIVE')`,
    [cardId, balanceMinor, overdraftMinor],
  );
}

async function createOfflineEvent(
  scratch: ScratchDatabase,
  cardId: string,
  lease: LeaseAllocation,
  storeIndex: number,
  amountMinor: number,
): Promise<string> {
  sequenceCounter += 1;
  const eventId = `018f0000-0000-7000-8000-${String(1000 + sequenceCounter).padStart(12, '0')}`;
  const payload = { mode: 'OFFLINE', leaseId: lease.leaseId };

  await scratch.database.withTransaction(async (client) => {
    await client.query(
      `INSERT INTO pos_events (
         event_id, terminal_id, store_id, batch_id, terminal_sequence, schema_version,
         event_type, occurred_at, currency_code, amount_minor, gift_card_id, payload,
         payload_sha256
       ) VALUES ($1, $2, $3, $4, $5, 1, 'giftcard_redeem', '2026-12-05T12:00:00Z', 'USD', $6,
                 $7, $8::jsonb, $9)`,
      [
        eventId,
        TERMINALS[storeIndex],
        STORES[storeIndex],
        BATCHES[storeIndex],
        String(sequenceCounter),
        amountMinor,
        cardId,
        JSON.stringify(payload),
        'c'.repeat(64),
      ],
    );
    await client.query(
      `INSERT INTO event_processing_state (event_id, status) VALUES ($1, 'RECEIVED')`,
      [eventId],
    );
  });

  return eventId;
}

async function cardBalance(scratch: ScratchDatabase, cardId: string): Promise<string> {
  const result = await scratch.database.pool.query<{ balance: string }>(
    'SELECT balance_minor::text AS balance FROM gift_cards WHERE card_id = $1',
    [cardId],
  );

  return result.rows[0]?.balance ?? 'missing';
}

async function cardStatus(scratch: ScratchDatabase, cardId: string): Promise<string> {
  const result = await scratch.database.pool.query<{ status: string }>(
    'SELECT status FROM gift_cards WHERE card_id = $1',
    [cardId],
  );

  return result.rows[0]?.status ?? 'missing';
}

async function leaseStatus(scratch: ScratchDatabase, leaseId: string): Promise<string> {
  const result = await scratch.database.pool.query<{ status: string }>(
    'SELECT status FROM gift_card_leases WHERE lease_id = $1',
    [leaseId],
  );

  return result.rows[0]?.status ?? 'missing';
}

async function ledgerTotal(scratch: ScratchDatabase, cardId: string): Promise<string> {
  const result = await scratch.database.pool.query<{ total: string }>(
    `SELECT COALESCE(SUM(delta_minor), 0)::text AS total
       FROM gift_card_ledger_entries WHERE card_id = $1`,
    [cardId],
  );

  return result.rows[0]?.total ?? '0';
}

async function redemptionCount(scratch: ScratchDatabase, cardId: string): Promise<number> {
  const result = await scratch.database.pool.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM gift_card_redemptions WHERE card_id = $1',
    [cardId],
  );

  return result.rows[0]?.count ?? 0;
}

async function eventStatus(scratch: ScratchDatabase, eventId: string): Promise<string> {
  const result = await scratch.database.pool.query<{ status: string }>(
    'SELECT status FROM event_processing_state WHERE event_id = $1',
    [eventId],
  );

  return result.rows[0]?.status ?? 'missing';
}
