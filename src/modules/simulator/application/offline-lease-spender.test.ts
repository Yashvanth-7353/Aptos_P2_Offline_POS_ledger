import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { isAppError } from '../../../shared/errors/app-error.js';
import { LocalDatabase } from '../infrastructure/local-database.js';
import { LocalEventStore } from '../infrastructure/local-event-store.js';
import { LocalLeaseStore, type LocalLeaseInput } from '../infrastructure/local-lease-store.js';
import { OfflineLeaseSpender, type OfflineSpendInput } from './offline-lease-spender.js';

/**
 * Terminal-local spending across a durable SQLite file (T025).
 *
 * Proven here: a spend decrements the lease and records the event and outbox atomically; the spend
 * survives reopening the database; replaying one redemption ID spends once; the cap, expiry, closed
 * state and card/terminal/currency binding are enforced; and a conflicting replay rolls back.
 */

const LEASE_ID = '018f0000-0000-7000-8000-000000000801';
const TERMINAL_ID = 'TERMINAL-1';
const CARD_ID = 'CARD-1';
const STORE_ID = 'STORE-1';
const NOW = new Date('2026-12-05T12:30:00.000Z');

let directory: string;
let database: LocalDatabase;
let events: LocalEventStore;
let leases: LocalLeaseStore;
let spender: OfflineLeaseSpender;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'aptos-offline-spend-'));
  open();
});

afterEach(async () => {
  database.close();
  await rm(directory, { recursive: true, force: true });
});

function open(): void {
  database = new LocalDatabase({ path: join(directory, 'terminal.sqlite'), now: () => NOW });
  events = new LocalEventStore(database);
  leases = new LocalLeaseStore(database);
  spender = new OfflineLeaseSpender(database, events, leases, () => NOW);
}

function seedLease(overrides: Partial<LocalLeaseInput> = {}): void {
  leases.saveLease({
    leaseId: LEASE_ID,
    giftCardId: CARD_ID,
    terminalId: TERMINAL_ID,
    currencyCode: 'USD',
    authorizedMinor: 2500n,
    issuedAt: '2026-12-05T12:00:00.000Z',
    expiresAt: '2026-12-05T13:00:00.000Z',
    ...overrides,
  });
}

function spend(overrides: Partial<OfflineSpendInput> = {}): OfflineSpendInput {
  return {
    leaseId: LEASE_ID,
    redemptionEventId: randomUUID(),
    cardId: CARD_ID,
    storeId: STORE_ID,
    terminalId: TERMINAL_ID,
    currencyCode: 'USD',
    amountMinor: 1000n,
    occurredAt: '2026-12-05T12:15:00.000Z',
    ...overrides,
  };
}

describe('terminal-local offline spending', () => {
  it('decrements the lease and records the event with its outbox row atomically', () => {
    seedLease();

    const result = spender.spend(spend());

    expect(result.duplicate).toBe(false);
    expect(result.spentMinor).toBe('1000');
    expect(result.remainingMinor).toBe('1500');
    expect(result.event.event.eventType).toBe('giftcard_redeem');
    expect(result.event.outboxStatus).toBe('PENDING');

    const outbox = database.connection
      .prepare('SELECT status FROM event_outbox WHERE event_id = ?')
      .get(result.event.event.eventId) as { status: string };
    expect(outbox.status).toBe('PENDING');
  });

  it('keeps spend across a restart of the terminal database', () => {
    seedLease();
    spender.spend(spend());

    database.close();
    open();

    expect(leases.get(LEASE_ID)?.spentMinor).toBe(1000n);

    const second = spender.spend(spend({ amountMinor: 500n }));
    expect(second.spentMinor).toBe('1500');
  });

  it('spends once when the same redemption ID is replayed', () => {
    seedLease();
    const input = spend();

    expect(spender.spend(input).duplicate).toBe(false);
    const replay = spender.spend(input);

    expect(replay.duplicate).toBe(true);
    expect(replay.spentMinor).toBe('1000');
    expect(leases.get(LEASE_ID)?.spentMinor).toBe(1000n);

    const count = database.connection
      .prepare('SELECT count(*) AS count FROM local_transactions')
      .get() as { count: number };
    expect(Number(count.count)).toBe(1);
  });

  it('refuses spend above the lease cap without recording anything', () => {
    seedLease();

    expect(() => spender.spend(spend({ amountMinor: 3000n }))).toThrowError(
      /insufficient remaining authority/,
    );
    expect(leases.get(LEASE_ID)?.spentMinor).toBe(0n);

    const count = database.connection
      .prepare('SELECT count(*) AS count FROM local_transactions')
      .get() as { count: number };
    expect(Number(count.count)).toBe(0);
  });

  it('refuses an expired, closed or mismatched lease', () => {
    seedLease();

    const expiredLeaseId = '018f0000-0000-7000-8000-000000000802';
    seedLease({
      leaseId: expiredLeaseId,
      issuedAt: '2026-12-05T08:00:00.000Z',
      expiresAt: '2026-12-05T09:00:00.000Z',
    });
    expect(() => spender.spend(spend({ leaseId: expiredLeaseId }))).toThrowError(/expired/);

    const closedLeaseId = '018f0000-0000-7000-8000-000000000803';
    seedLease({ leaseId: closedLeaseId });
    leases.markClosed(closedLeaseId, 'CLOSED');
    expect(() => spender.spend(spend({ leaseId: closedLeaseId }))).toThrowError(/CLOSED/);

    expect(() => spender.spend(spend({ currencyCode: 'EUR' }))).toThrowError(
      /currency does not match/,
    );
    expect(() => spender.spend(spend({ terminalId: 'TERMINAL-2' }))).toThrowError(
      /does not authorize this card on this terminal/,
    );
  });

  it('rolls the whole spend back when the redemption ID conflicts', () => {
    seedLease();
    const input = spend();
    spender.spend(input);

    try {
      spender.spend({ ...input, amountMinor: 500n });
      expect.unreachable('expected a payload conflict');
    } catch (error) {
      expect(isAppError(error)).toBe(true);
      expect(isAppError(error) ? error.code : undefined).toBe('EVENT_ID_PAYLOAD_CONFLICT');
    }

    expect(leases.get(LEASE_ID)?.spentMinor).toBe(1000n);
  });
});
