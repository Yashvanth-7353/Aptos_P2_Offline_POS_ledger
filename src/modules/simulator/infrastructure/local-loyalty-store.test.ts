import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LocalDatabase } from './local-database.js';
import { LocalLoyaltyStore, type LocalLoyaltyOperation } from './local-loyalty-store.js';

/**
 * Terminal-local loyalty components in SQLite (T026).
 *
 * Proven here: an operation persists with its replica component; replaying the operation ID changes
 * nothing; component state survives a restart; and the 500 - 300 - 300 example leaves debt with
 * nothing spendable until a later earning offsets it.
 */

const CUSTOMER = 'CUSTOMER-1';

let directory: string;
let database: LocalDatabase;
let store: LocalLoyaltyStore;
let nextId = 0;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'aptos-loyalty-'));
  database = new LocalDatabase({ path: join(directory, 'terminal.sqlite') });
  store = new LocalLoyaltyStore(database);
});

afterEach(async () => {
  database.close();
  await rm(directory, { recursive: true, force: true });
});

function operation(
  replicaId: string,
  type: 'EARN' | 'BURN',
  points: number,
  cumulative: number,
): LocalLoyaltyOperation {
  nextId += 1;

  return {
    operationEventId: `018f0000-0000-7000-8000-${String(2000 + nextId).padStart(12, '0')}`,
    customerId: CUSTOMER,
    replicaId,
    type,
    points: BigInt(points),
    cumulativeComponentAfter: BigInt(cumulative),
  };
}

describe('terminal-local loyalty components', () => {
  it('records operations and converges 500 - 300 - 300 to debt', () => {
    store.recordOperation(operation('A', 'EARN', 500, 500));
    store.recordOperation(operation('B', 'BURN', 300, 300));
    const result = store.recordOperation(operation('C', 'BURN', 300, 300));

    expect(result).toMatchObject({
      earnedTotal: 500n,
      burnedTotal: 600n,
      balance: -100n,
      hasDebt: true,
      spendable: 0n,
    });
  });

  it('ignores a replayed operation ID', () => {
    const earn = operation('A', 'EARN', 500, 500);
    store.recordOperation(earn);
    const replay = store.recordOperation({ ...earn, points: 100n, cumulativeComponentAfter: 500n });

    expect(replay.applied).toBe(false);
    expect(replay.balance).toBe(500n);
    expect(store.getBalance(CUSTOMER).earnedTotal).toBe(500n);
  });

  it('keeps component state across a restart', () => {
    store.recordOperation(operation('A', 'EARN', 500, 500));
    store.recordOperation(operation('B', 'BURN', 300, 300));

    database.close();
    database = new LocalDatabase({ path: join(directory, 'terminal.sqlite') });
    store = new LocalLoyaltyStore(database);

    expect(store.getBalance(CUSTOMER)).toMatchObject({
      earnedTotal: 500n,
      burnedTotal: 300n,
      balance: 200n,
    });
  });

  it('leaves 50 spendable after a later 150 earning offsets debt', () => {
    store.recordOperation(operation('A', 'EARN', 500, 500));
    store.recordOperation(operation('B', 'BURN', 300, 300));
    store.recordOperation(operation('C', 'BURN', 300, 300));
    const result = store.recordOperation(operation('D', 'EARN', 150, 150));

    expect(result).toMatchObject({ balance: 50n, hasDebt: false, spendable: 50n });
  });
});
