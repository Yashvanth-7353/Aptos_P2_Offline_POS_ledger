import { AppError } from '../../../shared/errors/app-error.js';
import type { LocalDatabase } from './local-database.js';

/**
 * Terminal-local loyalty components (T026; ADR-016).
 *
 * Each terminal is the single writer for its replica. It records the operation and the replica's
 * cumulative component after it in one transaction, so a crash cannot keep one without the other.
 * Replaying an operation ID writes nothing and returns the current balance.
 */

export interface LocalLoyaltyOperation {
  readonly operationEventId: string;
  readonly customerId: string;
  readonly replicaId: string;
  readonly type: 'EARN' | 'BURN';
  readonly points: bigint;
  readonly cumulativeComponentAfter: bigint;
}

export interface LocalLoyaltyBalance {
  readonly customerId: string;
  readonly earnedTotal: bigint;
  readonly burnedTotal: bigint;
  readonly balance: bigint;
  readonly hasDebt: boolean;
  readonly spendable: bigint;
  readonly applied: boolean;
}

interface ComponentRow {
  readonly earned_component: string;
  readonly burned_component: string;
}

const FIND_OPERATION_SQL = `
  SELECT operation_event_id FROM local_loyalty_operations WHERE operation_event_id = ?
`;

const INSERT_OPERATION_SQL = `
  INSERT INTO local_loyalty_operations (
    operation_event_id, customer_id, replica_id, operation_type, points,
    cumulative_component_after, created_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?)
`;

const SELECT_COMPONENT_SQL = `
  SELECT earned_component, burned_component
    FROM local_loyalty_components
   WHERE customer_id = ? AND replica_id = ?
`;

const UPSERT_COMPONENT_SQL = `
  INSERT INTO local_loyalty_components (
    customer_id, replica_id, earned_component, burned_component
  ) VALUES (?, ?, ?, ?)
  ON CONFLICT (customer_id, replica_id) DO UPDATE SET
    earned_component = excluded.earned_component,
    burned_component = excluded.burned_component
`;

const SUM_COMPONENTS_SQL = `
  SELECT COALESCE(SUM(CAST(earned_component AS INTEGER)), 0) AS earned,
         COALESCE(SUM(CAST(burned_component AS INTEGER)), 0) AS burned
    FROM local_loyalty_components
   WHERE customer_id = ?
`;

export class LocalLoyaltyStore {
  readonly #database: LocalDatabase;

  constructor(database: LocalDatabase) {
    this.#database = database;
  }

  recordOperation(operation: LocalLoyaltyOperation): LocalLoyaltyBalance {
    return this.#database.runInTransaction(() => {
      const existing = this.#database.connection
        .prepare(FIND_OPERATION_SQL)
        .get(operation.operationEventId);

      if (existing !== undefined) {
        return { ...this.#getBalanceInternal(operation.customerId), applied: false };
      }

      const current = this.#readComponent(operation);

      if (operation.points <= 0n || operation.cumulativeComponentAfter < operation.points) {
        throw new AppError('VALIDATION_ERROR', 'The loyalty operation is invalid', {
          details: { field: 'points' },
        });
      }

      const earned =
        operation.type === 'EARN'
          ? maximum(current?.earned ?? 0n, operation.cumulativeComponentAfter)
          : (current?.earned ?? 0n);
      const burned =
        operation.type === 'BURN'
          ? maximum(current?.burned ?? 0n, operation.cumulativeComponentAfter)
          : (current?.burned ?? 0n);

      this.#database.connection
        .prepare(INSERT_OPERATION_SQL)
        .run(
          operation.operationEventId,
          operation.customerId,
          operation.replicaId,
          operation.type,
          operation.points.toString(),
          operation.cumulativeComponentAfter.toString(),
          this.#database.now.toISOString(),
        );
      this.#database.connection
        .prepare(UPSERT_COMPONENT_SQL)
        .run(operation.customerId, operation.replicaId, earned.toString(), burned.toString());

      return { ...this.#getBalanceInternal(operation.customerId), applied: true };
    });
  }

  getBalance(customerId: string): LocalLoyaltyBalance {
    return { ...this.#getBalanceInternal(customerId), applied: false };
  }

  #readComponent(operation: LocalLoyaltyOperation): { earned: bigint; burned: bigint } | undefined {
    const row = this.#database.connection
      .prepare(SELECT_COMPONENT_SQL)
      .get(operation.customerId, operation.replicaId) as ComponentRow | undefined;

    if (row === undefined) {
      return undefined;
    }

    return {
      earned: BigInt(row.earned_component),
      burned: BigInt(row.burned_component),
    };
  }

  #getBalanceInternal(customerId: string): Omit<LocalLoyaltyBalance, 'applied'> {
    const row = this.#database.connection.prepare(SUM_COMPONENTS_SQL).get(customerId) as
      { earned: bigint | number; burned: bigint | number } | undefined;
    const earnedTotal = BigInt(row?.earned ?? 0);
    const burnedTotal = BigInt(row?.burned ?? 0);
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
}

function maximum(left: bigint, right: bigint): bigint {
  return left > right ? left : right;
}
