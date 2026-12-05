import { describe, expect, it } from 'vitest';

import {
  applyOperation,
  balanceOf,
  mergeComponents,
  type CounterComponent,
  type LoyaltyOperation,
} from './pn-counter.js';

const CUSTOMER = 'CUSTOMER-1';

function operation(
  replicaId: string,
  type: 'EARN' | 'BURN',
  points: bigint,
  cumulative: bigint,
): LoyaltyOperation {
  return {
    operationEventId: `${replicaId}-${type}-${points}`,
    customerId: CUSTOMER,
    replicaId,
    type,
    points,
    cumulativeComponentAfter: cumulative,
  };
}

function components(operations: readonly LoyaltyOperation[]): CounterComponent[] {
  return operations.reduce<CounterComponent[]>(
    (current, next) => applyOperation(current, next),
    [],
  );
}

describe('loyalty PN-counter', () => {
  it('starts at zero and treats a positive balance as spendable', () => {
    expect(balanceOf(CUSTOMER, [])).toEqual({
      customerId: CUSTOMER,
      earnedTotal: 0n,
      burnedTotal: 0n,
      balance: 0n,
      hasDebt: false,
      spendable: 0n,
    });
  });

  it('converges the 500 - 300 - 300 example to -100 in either order', () => {
    const earn = operation('replica-a', 'EARN', 500n, 500n);
    const burnOne = operation('replica-b', 'BURN', 300n, 300n);
    const burnTwo = operation('replica-c', 'BURN', 300n, 300n);

    for (const ordered of [
      [earn, burnOne, burnTwo],
      [burnTwo, earn, burnOne],
      [burnOne, burnTwo, earn],
    ]) {
      const balance = balanceOf(CUSTOMER, components(ordered));

      expect(balance).toMatchObject({
        earnedTotal: 500n,
        burnedTotal: 600n,
        balance: -100n,
        hasDebt: true,
        spendable: 0n,
      });
    }
  });

  it('leaves 50 spendable after a later 150 earning offsets the debt', () => {
    const balance = balanceOf(
      CUSTOMER,
      components([
        operation('replica-a', 'EARN', 500n, 500n),
        operation('replica-b', 'BURN', 300n, 300n),
        operation('replica-c', 'BURN', 300n, 300n),
        operation('replica-d', 'EARN', 150n, 150n),
      ]),
    );

    expect(balance.balance).toBe(50n);
    expect(balance.hasDebt).toBe(false);
    expect(balance.spendable).toBe(50n);
  });

  it('merges commutatively, associatively and idempotently', () => {
    const a: CounterComponent = { replicaId: 'a', earned: 500n, burned: 0n };
    const b: CounterComponent = { replicaId: 'b', earned: 200n, burned: 100n };
    const c: CounterComponent = { replicaId: 'c', earned: 0n, burned: 300n };

    const left = mergeComponents(mergeComponents([a], [b]), [c]);
    const right = mergeComponents([a], mergeComponents([b], [c]));

    expect(left).toEqual(right);
    expect(mergeComponents(left, left)).toEqual(left);

    const balance = balanceOf(CUSTOMER, left);
    expect(balance.balance).toBe(300n);
    expect(balance.spendable).toBe(300n);
  });

  it('never adds a replayed operation twice, even with a higher cumulative value', () => {
    const first = operation('replica-a', 'EARN', 500n, 500n);
    const replay = { ...first, points: 100n, cumulativeComponentAfter: 500n };

    const once = components([first]);
    const twice = components([first, replay]);

    expect(twice).toEqual(once);
    expect(balanceOf(CUSTOMER, twice).balance).toBe(500n);
  });
});
