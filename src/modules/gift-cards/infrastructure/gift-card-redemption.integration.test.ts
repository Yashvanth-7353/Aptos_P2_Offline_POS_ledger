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
import type { OnlineRedemptionCommand } from '../application/gift-card-redemption-repository.js';
import { PostgresGiftCardRedemptionRepository } from './postgres-gift-card-redemption-repository.js';

/**
 * Exact online gift-card redemption against real PostgreSQL (T023).
 *
 * Proven here: one debit per source event with an immutable ledger entry; an identical retry writes
 * nothing; a changed payload under the same event conflicts; two simultaneous $20 redemptions
 * against $30 yield exactly one success and $10 remaining (the card row lock, not process memory);
 * insufficient balance, currency mismatch, a non-active card and unknown cards fail with stable
 * codes and write nothing; and active lease escrow reduces what online redemption may spend.
 */
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const logger = createLogger({ level: 'silent', environment: 'test' });
const STORE_ID = 'STORE-GIFTCARD';
const TERMINAL_ID = 'TERMINAL-GIFTCARD';
const BATCH_ID = '018f0000-0000-7000-8000-000000000401';

const probe = await probePostgres();

if (!probe.available) {
  console.warn(
    `PostgreSQL is not reachable at ${describeDatabaseTarget(databaseUrlFromEnvironment())}; skipping gift-card redemption integration tests (${probe.reason ?? 'unknown reason'}). Start it with "docker compose up -d postgres".`,
  );
}

const describeGiftCard = probe.available ? describe : describe.skip;

/** Terminal sequences are unique per terminal; one counter keeps every generated event valid. */
let sequenceCounter = 0;

describeGiftCard('online gift-card redemption', () => {
  let scratch: ScratchDatabase;
  let repository: PostgresGiftCardRedemptionRepository;

  beforeAll(async () => {
    scratch = await createScratchDatabase(logger);
    await runRepositoryMigrations(scratch.database, logger);
    await seedStore(scratch);
    repository = new PostgresGiftCardRedemptionRepository(scratch.database);
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  it('debits the card once and appends one redemption and ledger entry', async () => {
    const cardId = 'CARD-ONCE';
    const eventId = await createEvent(scratch, cardId, 2000);
    await createCard(scratch, cardId, 3000);

    const receipt = await repository.redeem(command(eventId, cardId, 2000));

    expect(receipt).toMatchObject({
      cardId,
      redemptionEventId: eventId,
      status: 'APPLIED',
      currencyCode: 'USD',
      amountMinor: '2000',
      remainingBalanceMinor: '1000',
      duplicate: false,
    });

    expect(await cardBalance(scratch, cardId)).toBe('1000');
    expect(await redemptionCount(scratch, cardId)).toBe(1);
    expect(await ledgerDeltas(scratch, cardId)).toEqual(['-2000']);

    const redemption = await scratch.database.pool.query<{
      mode: string;
      status: string;
      currency_code: string;
    }>(
      'SELECT mode, status, currency_code FROM gift_card_redemptions WHERE redemption_event_id = $1',
      [eventId],
    );

    expect(redemption.rows[0]).toEqual({
      mode: 'ONLINE',
      status: 'APPLIED',
      currency_code: 'USD',
    });
  });

  it('treats an identical retry as a read and never debits twice', async () => {
    const cardId = 'CARD-RETRY';
    const eventId = await createEvent(scratch, cardId, 2000);
    await createCard(scratch, cardId, 3000);

    const first = await repository.redeem(command(eventId, cardId, 2000));
    const second = await repository.redeem(command(eventId, cardId, 2000));

    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(second.remainingBalanceMinor).toBe('1000');
    expect(await cardBalance(scratch, cardId)).toBe('1000');
    expect(await redemptionCount(scratch, cardId)).toBe(1);
    expect(await ledgerDeltas(scratch, cardId)).toEqual(['-2000']);
  });

  it('rejects a changed amount under an applied event ID', async () => {
    const cardId = 'CARD-CONFLICT';
    const eventId = await createEvent(scratch, cardId, 2000);
    await createCard(scratch, cardId, 3000);

    await repository.redeem(command(eventId, cardId, 2000));

    await expect(repository.redeem(command(eventId, cardId, 1500))).rejects.toSatisfy(
      isCode('EVENT_ID_PAYLOAD_CONFLICT'),
    );
    expect(await cardBalance(scratch, cardId)).toBe('1000');
    expect(await ledgerDeltas(scratch, cardId)).toEqual(['-2000']);
  });

  it('rejects a command whose terminal disagrees with the stored event', async () => {
    const cardId = 'CARD-TERMINAL';
    const eventId = await createEvent(scratch, cardId, 1000);
    await createCard(scratch, cardId, 3000);

    await expect(
      repository.redeem({ ...command(eventId, cardId, 1000), terminalId: 'TERMINAL-OTHER' }),
    ).rejects.toSatisfy(isCode('EVENT_ID_PAYLOAD_CONFLICT'));

    expect(await cardBalance(scratch, cardId)).toBe('3000');
    expect(await redemptionCount(scratch, cardId)).toBe(0);
  });

  it('rejects a non-positive amount before touching the database', async () => {
    const cardId = 'CARD-ZERO';
    const eventId = await createEvent(scratch, cardId, '0');
    await createCard(scratch, cardId, 3000);

    await expect(repository.redeem(command(eventId, cardId, 0))).rejects.toSatisfy(
      isCode('VALIDATION_ERROR'),
    );

    expect(await cardBalance(scratch, cardId)).toBe('3000');
    expect(await redemptionCount(scratch, cardId)).toBe(0);
  });

  it('lets exactly one of two simultaneous $20 redemptions spend a $30 card', async () => {
    const cardId = 'CARD-RACE';
    const firstEvent = await createEvent(scratch, cardId, 2000);
    const secondEvent = await createEvent(scratch, cardId, 2000);
    await createCard(scratch, cardId, 3000);

    const results = await Promise.allSettled([
      repository.redeem(command(firstEvent, cardId, 2000)),
      repository.redeem(command(secondEvent, cardId, 2000)),
    ]);

    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toSatisfy(isCode('INSUFFICIENT_BALANCE'));
    expect(await cardBalance(scratch, cardId)).toBe('1000');
    expect(await redemptionCount(scratch, cardId)).toBe(1);
    expect(await ledgerDeltas(scratch, cardId)).toEqual(['-2000']);
  });

  it('refuses an amount above the balance without writing anything', async () => {
    const cardId = 'CARD-POOR';
    const eventId = await createEvent(scratch, cardId, 5000);
    await createCard(scratch, cardId, 3000);

    await expect(repository.redeem(command(eventId, cardId, 5000))).rejects.toSatisfy(
      isCode('INSUFFICIENT_BALANCE'),
    );

    expect(await cardBalance(scratch, cardId)).toBe('3000');
    expect(await redemptionCount(scratch, cardId)).toBe(0);
    expect(await ledgerDeltas(scratch, cardId)).toEqual([]);
  });

  it('refuses a currency that differs from the card currency', async () => {
    const cardId = 'CARD-CURRENCY';
    const eventId = await createEvent(scratch, cardId, 1000, 'EUR');
    await createCard(scratch, cardId, 3000);

    await expect(repository.redeem(command(eventId, cardId, 1000, 'EUR'))).rejects.toSatisfy(
      isCode('BUSINESS_RULE_VIOLATION'),
    );

    expect(await cardBalance(scratch, cardId)).toBe('3000');
    expect(await redemptionCount(scratch, cardId)).toBe(0);
  });

  it('reserves unclosed lease escrow before allowing an online spend', async () => {
    const cardId = 'CARD-LEASE';
    const largeEvent = await createEvent(scratch, cardId, 2000);
    const smallEvent = await createEvent(scratch, cardId, 500);
    await createCard(scratch, cardId, 3000);
    await createActiveLease(scratch, cardId, 2500);

    await expect(repository.redeem(command(largeEvent, cardId, 2000))).rejects.toSatisfy(
      isCode('INSUFFICIENT_BALANCE'),
    );

    const receipt = await repository.redeem(command(smallEvent, cardId, 500));
    expect(receipt.remainingBalanceMinor).toBe('2500');
    expect(await cardBalance(scratch, cardId)).toBe('2500');
  });

  it('refuses a non-active card and reports an unknown card', async () => {
    const cardId = 'CARD-BLOCKED';
    const eventId = await createEvent(scratch, cardId, 1000);
    await createCard(scratch, cardId, 3000, 'BLOCKED');

    await expect(repository.redeem(command(eventId, cardId, 1000))).rejects.toSatisfy(
      isCode('BUSINESS_RULE_VIOLATION'),
    );

    const missingCardEvent = await createEvent(scratch, 'CARD-MISSING', 1000);
    await expect(
      repository.redeem(command(missingCardEvent, 'CARD-MISSING', 1000)),
    ).rejects.toSatisfy(isCode('GIFT_CARD_NOT_FOUND'));
  });
});

function command(
  redemptionEventId: string,
  cardId: string,
  amountMinor: number,
  currencyCode = 'USD',
): OnlineRedemptionCommand {
  return {
    redemptionEventId,
    cardId,
    storeId: STORE_ID,
    terminalId: TERMINAL_ID,
    currencyCode,
    amountMinor: BigInt(amountMinor),
  };
}

function isCode(code: string) {
  return (error: unknown): boolean => isAppError(error) && error.code === code;
}

async function seedStore(scratch: ScratchDatabase): Promise<void> {
  await scratch.database.withTransaction(async (client) => {
    await client.query(
      `INSERT INTO stores (store_id, name, timezone, business_day_cutoff, currency_code, status)
       VALUES ($1, 'Gift-card store', 'America/New_York', '02:00', 'USD', 'ACTIVE')`,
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
       ) VALUES ($1, $2, $3, $4, 100, 'COMPLETED')`,
      [BATCH_ID, TERMINAL_ID, STORE_ID, 'b'.repeat(64)],
    );
  });
}

async function createCard(
  scratch: ScratchDatabase,
  cardId: string,
  balanceMinor: number,
  status = 'ACTIVE',
): Promise<void> {
  await scratch.database.pool.query(
    `INSERT INTO gift_cards (card_id, currency_code, balance_minor, status)
     VALUES ($1, 'USD', $2, $3)`,
    [cardId, balanceMinor, status],
  );
}

/** Insert the ingested source event a redemption is keyed by; returns its id. */
async function createEvent(
  scratch: ScratchDatabase,
  cardId: string,
  amountMinor: number | string,
  currencyCode = 'USD',
): Promise<string> {
  sequenceCounter += 1;
  const eventId = `018f0000-0000-7000-8000-${String(500 + sequenceCounter).padStart(12, '0')}`;

  await scratch.database.pool.query(
    `INSERT INTO pos_events (
       event_id, terminal_id, store_id, batch_id, terminal_sequence, schema_version,
       event_type, occurred_at, currency_code, amount_minor, gift_card_id, payload, payload_sha256
     ) VALUES ($1, $2, $3, $4, $5, 1, 'giftcard_redeem', '2026-12-05T12:00:00Z', $6, $7, $8,
               '{}'::jsonb, $9)`,
    [
      eventId,
      TERMINAL_ID,
      STORE_ID,
      BATCH_ID,
      String(sequenceCounter),
      currencyCode,
      amountMinor,
      cardId,
      'c'.repeat(64),
    ],
  );

  return eventId;
}

async function createActiveLease(
  scratch: ScratchDatabase,
  cardId: string,
  authorizedMinor: number,
): Promise<void> {
  await scratch.database.pool.query(
    `INSERT INTO gift_card_leases (
       lease_id, card_id, store_id, terminal_id, currency_code, authorized_minor, status,
       fencing_epoch, issued_at, expires_at, token_hash
     ) VALUES ($1, $2, $3, $4, 'USD', $5, 'ACTIVE', 1, now(), now() + interval '1 hour', $6)`,
    [
      `018f0000-0000-7000-8000-${String(900 + authorizedMinor).padStart(12, '0')}`,
      cardId,
      STORE_ID,
      TERMINAL_ID,
      authorizedMinor,
      'd'.repeat(64),
    ],
  );
}

async function cardBalance(scratch: ScratchDatabase, cardId: string): Promise<string> {
  const result = await scratch.database.pool.query<{ balance: string }>(
    'SELECT balance_minor::text AS balance FROM gift_cards WHERE card_id = $1',
    [cardId],
  );

  return result.rows[0]?.balance ?? 'missing';
}

async function redemptionCount(scratch: ScratchDatabase, cardId: string): Promise<number> {
  const result = await scratch.database.pool.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM gift_card_redemptions WHERE card_id = $1',
    [cardId],
  );

  return result.rows[0]?.count ?? 0;
}

async function ledgerDeltas(scratch: ScratchDatabase, cardId: string): Promise<string[]> {
  const result = await scratch.database.pool.query<{ delta: string }>(
    `SELECT delta_minor::text AS delta FROM gift_card_ledger_entries
      WHERE card_id = $1 ORDER BY created_at ASC`,
    [cardId],
  );

  return result.rows.map((row) => row.delta);
}
