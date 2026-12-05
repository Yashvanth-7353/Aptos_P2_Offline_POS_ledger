import { createHash } from 'node:crypto';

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
import type { AllocateLeaseCommand } from '../application/gift-card-lease-repository.js';
import { PostgresGiftCardLeaseRepository } from './postgres-gift-card-lease-repository.js';
import { PostgresGiftCardRedemptionRepository } from './postgres-gift-card-redemption-repository.js';

/**
 * Globally bounded offline escrow and signed leases against real PostgreSQL (T024).
 *
 * Proven here: the worked example ($30 card, $25 risk, two $25 leases) is permitted and a third is
 * refused; concurrent allocations cannot exceed the global budget; per-lease and per-terminal caps
 * hold; a lease encumbers online spendable balance; the signed token round-trips and its hash, not
 * the token, is stored; and modified, expired, fenced and stale-epoch claims fail verification.
 */
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const logger = createLogger({ level: 'silent', environment: 'test' });
const SECRET = 'l'.repeat(32);
const STORE_ID = 'STORE-LEASE';
const BATCH_ID = '018f0000-0000-7000-8000-000000000701';
const TERMINALS = Array.from({ length: 10 }, (_, index) => `TERMINAL-LEASE-${index + 1}`);

const probe = await probePostgres();

if (!probe.available) {
  console.warn(
    `PostgreSQL is not reachable at ${describeDatabaseTarget(databaseUrlFromEnvironment())}; skipping gift-card lease integration tests (${probe.reason ?? 'unknown reason'}). Start it with "docker compose up -d postgres".`,
  );
}

const describeLeases = probe.available ? describe : describe.skip;

let sequenceCounter = 0;

describeLeases('offline lease allocation', () => {
  let scratch: ScratchDatabase;
  let leases: PostgresGiftCardLeaseRepository;
  let redemptions: PostgresGiftCardRedemptionRepository;

  beforeAll(async () => {
    scratch = await createScratchDatabase(logger);
    await runRepositoryMigrations(scratch.database, logger);
    await seed(scratch);
    leases = new PostgresGiftCardLeaseRepository(scratch.database, { secret: SECRET });
    redemptions = new PostgresGiftCardRedemptionRepository(scratch.database);
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  it('permits the worked example and refuses the lease that would break the global bound', async () => {
    const cardId = 'CARD-WORKED';
    await createCard(scratch, cardId, 3000, 2500);

    const first = await leases.allocate(command(cardId, TERMINALS[0]!, 2500));
    const second = await leases.allocate(command(cardId, TERMINALS[1]!, 2500));

    expect(first.authorizedMinor).toBe('2500');
    expect(second.authorizedMinor).toBe('2500');
    expect(await outstanding(scratch, cardId)).toBe('5000');
    expect(await leaseCount(scratch, cardId)).toBe(2);

    await expect(leases.allocate(command(cardId, TERMINALS[2]!, 2500))).rejects.toSatisfy(
      isCode('INSUFFICIENT_OFFLINE_AUTHORITY'),
    );
    expect(await outstanding(scratch, cardId)).toBe('5000');
    expect(await leaseCount(scratch, cardId)).toBe(2);

    const claim = await leases.verifyClaim(first.token);
    expect(claim).toEqual({
      version: 1,
      leaseId: first.leaseId,
      cardId,
      storeId: STORE_ID,
      terminalId: TERMINALS[0],
      currencyCode: 'USD',
      authorizedMinor: '2500',
      issuedAt: first.issuedAt,
      expiresAt: first.expiresAt,
      fencingEpoch: first.fencingEpoch,
    });
  });

  it('stores only a hash of the signed token', async () => {
    const cardId = 'CARD-HASH';
    await createCard(scratch, cardId, 3000, 2500);
    const allocation = await leases.allocate(command(cardId, TERMINALS[0]!, 1000));

    const stored = await scratch.database.pool.query<{ token_hash: string }>(
      'SELECT token_hash FROM gift_card_leases WHERE lease_id = $1',
      [allocation.leaseId],
    );
    const expected = createHash('sha256').update(allocation.token, 'utf8').digest('hex');

    expect(allocation.tokenSha256).toBe(expected);
    expect(stored.rows[0]?.token_hash).toBe(expected);
    expect(stored.rows[0]?.token_hash).not.toBe(allocation.token);
  });

  it('caps a terminal across its leases and a single lease at the configured limit', async () => {
    const cardId = 'CARD-CAPS';
    await createCard(scratch, cardId, 10_000, 2500);

    const first = await leases.allocate(command(cardId, TERMINALS[3]!, 2500));
    expect(first.fencingEpoch).toBe('1');

    await expect(leases.allocate(command(cardId, TERMINALS[3]!, 2500))).rejects.toSatisfy(
      isCode('INSUFFICIENT_OFFLINE_AUTHORITY'),
    );
    await expect(leases.allocate(command(cardId, TERMINALS[4]!, 2600))).rejects.toSatisfy(
      isCode('VALIDATION_ERROR'),
    );
    expect(await leaseCount(scratch, cardId)).toBe(1);
  });

  it('never exceeds the global budget under concurrent allocation', async () => {
    const cardId = 'CARD-RACE';
    await createCard(scratch, cardId, 3000, 2500);

    const results = await Promise.allSettled(
      TERMINALS.slice(5).map((terminalId) => leases.allocate(command(cardId, terminalId, 2500))),
    );
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );

    expect(fulfilled).toHaveLength(2);
    expect(rejected).toHaveLength(3);
    for (const rejection of rejected) {
      expect(rejection.reason).toSatisfy(isCode('INSUFFICIENT_OFFLINE_AUTHORITY'));
    }
    expect(await outstanding(scratch, cardId)).toBe('5000');
    expect(await leaseCount(scratch, cardId)).toBe(2);
  });

  it('rejects a modified or expired claim', async () => {
    const cardId = 'CARD-TOKEN';
    await createCard(scratch, cardId, 3000, 2500);
    const allocation = await leases.allocate(command(cardId, TERMINALS[2]!, 500));

    const [payload, signature] = allocation.token.split('.') as [string, string];
    const modified = `${payload.slice(0, -1)}${payload.endsWith('A') ? 'B' : 'A'}`;

    await expect(leases.verifyClaim(`${modified}.${signature}`)).rejects.toSatisfy(
      isCode('LEASE_CLAIM_INVALID'),
    );

    const expiredAt = new Date(Date.parse(allocation.expiresAt) + 1_000);
    await expect(leases.verifyClaim(allocation.token, expiredAt)).rejects.toSatisfy(
      isCode('LEASE_CLAIM_INVALID'),
    );
  });

  it('rejects a fenced lease and a stale fencing epoch', async () => {
    const cardId = 'CARD-FENCE';
    await createCard(scratch, cardId, 3000, 2500);
    const fenced = await leases.allocate(command(cardId, TERMINALS[6]!, 500));
    const stale = await leases.allocate(command(cardId, TERMINALS[7]!, 500));

    await scratch.database.pool.query(
      `UPDATE gift_card_leases
          SET status = 'FENCED', fencing_epoch = fencing_epoch + 1
        WHERE lease_id = $1`,
      [fenced.leaseId],
    );
    await scratch.database.pool.query(
      'UPDATE gift_card_leases SET fencing_epoch = fencing_epoch + 1 WHERE lease_id = $1',
      [stale.leaseId],
    );

    await expect(leases.verifyClaim(fenced.token)).rejects.toSatisfy(
      isCode('LEASE_ALREADY_CLOSED'),
    );
    await expect(leases.verifyClaim(stale.token)).rejects.toSatisfy(isCode('LEASE_CLAIM_INVALID'));
  });

  it('reserves the lease against online spendable balance', async () => {
    const cardId = 'CARD-ENCUMBERED';
    await createCard(scratch, cardId, 3000, 2500);
    await leases.allocate(command(cardId, TERMINALS[8]!, 2500));

    const tooMuch = await createRedemptionEvent(scratch, cardId, TERMINALS[8]!, 1000);
    const allowed = await createRedemptionEvent(scratch, cardId, TERMINALS[8]!, 500);

    await expect(
      redemptions.redeem({
        redemptionEventId: tooMuch,
        cardId,
        storeId: STORE_ID,
        terminalId: TERMINALS[8]!,
        currencyCode: 'USD',
        amountMinor: 1000n,
      }),
    ).rejects.toSatisfy(isCode('INSUFFICIENT_BALANCE'));

    const receipt = await redemptions.redeem({
      redemptionEventId: allowed,
      cardId,
      storeId: STORE_ID,
      terminalId: TERMINALS[8]!,
      currencyCode: 'USD',
      amountMinor: 500n,
    });

    expect(receipt.remainingBalanceMinor).toBe('2500');
    expect(await cardBalance(scratch, cardId)).toBe('2500');
  });

  it('refuses an unknown card, a wrong currency, a blocked card and an inactive terminal', async () => {
    await expect(leases.allocate(command('CARD-UNKNOWN', TERMINALS[0]!, 500))).rejects.toSatisfy(
      isCode('GIFT_CARD_NOT_FOUND'),
    );

    const currencyCard = 'CARD-CURRENCY-LEASE';
    await createCard(scratch, currencyCard, 3000, 2500);
    await expect(
      leases.allocate(command(currencyCard, TERMINALS[0]!, 500, 'EUR')),
    ).rejects.toSatisfy(isCode('BUSINESS_RULE_VIOLATION'));

    const blockedCard = 'CARD-BLOCKED-LEASE';
    await createCard(scratch, blockedCard, 3000, 2500, 'BLOCKED');
    await expect(leases.allocate(command(blockedCard, TERMINALS[0]!, 500))).rejects.toSatisfy(
      isCode('BUSINESS_RULE_VIOLATION'),
    );

    const inactiveCard = 'CARD-INACTIVE-TERMINAL';
    await createCard(scratch, inactiveCard, 3000, 2500);
    await scratch.database.pool.query(
      "UPDATE terminals SET status = 'REVOKED' WHERE terminal_id = $1",
      [TERMINALS[9]],
    );
    await expect(leases.allocate(command(inactiveCard, TERMINALS[9]!, 500))).rejects.toSatisfy(
      isCode('TERMINAL_NOT_AUTHORIZED_FOR_STORE'),
    );
  });
});

function command(
  cardId: string,
  terminalId: string,
  requestedAmountMinor: number,
  currencyCode = 'USD',
): AllocateLeaseCommand {
  return {
    cardId,
    storeId: STORE_ID,
    terminalId,
    currencyCode,
    requestedAmountMinor: BigInt(requestedAmountMinor),
  };
}

function isCode(code: string) {
  return (error: unknown): boolean => isAppError(error) && error.code === code;
}

async function seed(scratch: ScratchDatabase): Promise<void> {
  await scratch.database.withTransaction(async (client) => {
    await client.query(
      `INSERT INTO stores (store_id, name, timezone, business_day_cutoff, currency_code, status)
       VALUES ($1, 'Lease store', 'America/New_York', '02:00', 'USD', 'ACTIVE')`,
      [STORE_ID],
    );

    for (const terminalId of TERMINALS) {
      await client.query(
        `INSERT INTO terminals (terminal_id, store_id, token_hash, status)
         VALUES ($1, $2, $3, 'ACTIVE')`,
        [terminalId, STORE_ID, 'a'.repeat(64)],
      );
    }

    await client.query(
      `INSERT INTO ingestion_batches (
         batch_id, terminal_id, store_id, payload_sha256, event_count, status
       ) VALUES ($1, $2, $3, $4, 100, 'COMPLETED')`,
      [BATCH_ID, TERMINALS[0], STORE_ID, 'b'.repeat(64)],
    );
  });
}

async function createCard(
  scratch: ScratchDatabase,
  cardId: string,
  balanceMinor: number,
  maxOfflineOverdraftMinor: number,
  status = 'ACTIVE',
): Promise<void> {
  await scratch.database.pool.query(
    `INSERT INTO gift_cards (
       card_id, currency_code, balance_minor, max_offline_overdraft_minor, status
     ) VALUES ($1, 'USD', $2, $3, $4)`,
    [cardId, balanceMinor, maxOfflineOverdraftMinor, status],
  );
}

async function createRedemptionEvent(
  scratch: ScratchDatabase,
  cardId: string,
  terminalId: string,
  amountMinor: number,
): Promise<string> {
  sequenceCounter += 1;
  const eventId = `018f0000-0000-7000-8000-${String(800 + sequenceCounter).padStart(12, '0')}`;

  await scratch.database.pool.query(
    `INSERT INTO pos_events (
       event_id, terminal_id, store_id, batch_id, terminal_sequence, schema_version,
       event_type, occurred_at, currency_code, amount_minor, gift_card_id, payload, payload_sha256
     ) VALUES ($1, $2, $3, $4, $5, 1, 'giftcard_redeem', '2026-12-05T12:00:00Z', 'USD', $6, $7,
               '{}'::jsonb, $8)`,
    [
      eventId,
      terminalId,
      STORE_ID,
      BATCH_ID,
      String(sequenceCounter),
      amountMinor,
      cardId,
      'c'.repeat(64),
    ],
  );

  return eventId;
}

async function outstanding(scratch: ScratchDatabase, cardId: string): Promise<string> {
  const result = await scratch.database.pool.query<{ total: string }>(
    `SELECT COALESCE(SUM(authorized_minor), 0)::text AS total
       FROM gift_card_leases
      WHERE card_id = $1 AND status IN ('ACTIVE', 'RECONCILING')`,
    [cardId],
  );

  return result.rows[0]?.total ?? '0';
}

async function leaseCount(scratch: ScratchDatabase, cardId: string): Promise<number> {
  const result = await scratch.database.pool.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM gift_card_leases WHERE card_id = $1',
    [cardId],
  );

  return result.rows[0]?.count ?? 0;
}

async function cardBalance(scratch: ScratchDatabase, cardId: string): Promise<string> {
  const result = await scratch.database.pool.query<{ balance: string }>(
    'SELECT balance_minor::text AS balance FROM gift_cards WHERE card_id = $1',
    [cardId],
  );

  return result.rows[0]?.balance ?? 'missing';
}
