import { AppError } from '../../../shared/errors/app-error.js';

/**
 * Loyalty PN-counter (T026; ADR-016, `STACK.md` §7.6).
 *
 * Every terminal is the single writer for its own replica component. An operation carries the
 * replica's cumulative earned or burned component *after* the operation, so the centre merges by
 * component-wise maximum — never by adding deltas. That makes the merge commutative, associative and
 * idempotent: replaying or reordering uploads cannot double count.
 *
 * Balance is `sum(earned) - sum(burned)`. A negative balance is debt, not an error; future earning
 * offsets debt before any points become spendable.
 */

export type LoyaltyOperationType = 'EARN' | 'BURN';

export interface CounterComponent {
  readonly replicaId: string;
  readonly earned: bigint;
  readonly burned: bigint;
}

export interface LoyaltyOperation {
  readonly operationEventId: string;
  readonly customerId: string;
  readonly replicaId: string;
  readonly type: LoyaltyOperationType;
  readonly points: bigint;
  readonly cumulativeComponentAfter: bigint;
}

export interface LoyaltyBalance {
  readonly customerId: string;
  readonly earnedTotal: bigint;
  readonly burnedTotal: bigint;
  readonly balance: bigint;
  readonly hasDebt: boolean;
  /** Only a positive balance can be spent; debt must be earned away first. */
  readonly spendable: bigint;
}

export function mergeComponents(
  left: readonly CounterComponent[],
  right: readonly CounterComponent[],
): CounterComponent[] {
  const merged = new Map<string, CounterComponent>();

  for (const component of [...left, ...right]) {
    const existing = merged.get(component.replicaId);

    merged.set(component.replicaId, {
      replicaId: component.replicaId,
      earned: maximum(existing?.earned ?? 0n, component.earned),
      burned: maximum(existing?.burned ?? 0n, component.burned),
    });
  }

  return [...merged.values()].sort((a, b) => a.replicaId.localeCompare(b.replicaId));
}

/** Merge one operation into the components: only that replica's side advances, and only upward. */
export function applyOperation(
  components: readonly CounterComponent[],
  operation: LoyaltyOperation,
): CounterComponent[] {
  const incoming: CounterComponent = {
    replicaId: operation.replicaId,
    earned: operation.type === 'EARN' ? operation.cumulativeComponentAfter : 0n,
    burned: operation.type === 'BURN' ? operation.cumulativeComponentAfter : 0n,
  };

  return mergeComponents(components, [incoming]);
}

export function balanceOf(
  customerId: string,
  components: readonly CounterComponent[],
): LoyaltyBalance {
  const earnedTotal = components.reduce((total, component) => total + component.earned, 0n);
  const burnedTotal = components.reduce((total, component) => total + component.burned, 0n);
  const balance = earnedTotal - burnedTotal;

  return {
    customerId,
    earnedTotal,
    burnedTotal,
    balance,
    hasDebt: balance < 0n,
    spendable: balance > 0n ? balance : 0n,
  };
}

export function assertOperation(operation: LoyaltyOperation): void {
  if (operation.points <= 0n) {
    throw new AppError('VALIDATION_ERROR', 'loyalty points must be positive', {
      details: { field: 'points' },
    });
  }

  if (operation.cumulativeComponentAfter < operation.points) {
    throw new AppError(
      'VALIDATION_ERROR',
      'a cumulative component cannot be smaller than the operation',
      { details: { field: 'cumulativeComponentAfter' } },
    );
  }
}

function maximum(left: bigint, right: bigint): bigint {
  return left > right ? left : right;
}
