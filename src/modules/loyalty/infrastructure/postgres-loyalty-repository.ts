import type { PoolClient } from 'pg';

import type { Database } from '../../../shared/db/database.js';
import { AppError } from '../../../shared/errors/app-error.js';
import {
  assertOperation,
  type LoyaltyOperation,
  type LoyaltyOperationType,
} from '../domain/pn-counter.js';
import type { LoyaltyMergeResult, LoyaltyRepository } from '../application/loyalty-repository.js';

/**
 * Central loyalty merge (T026; ADR-016).
 *
 * The caller supplies only the operation event ID. Customer, replica, type, points and the
 * cumulative component are read from the stored event, so the merge cannot be spoofed by the
 * uploader's record.
 *
 * The operation row is the idempotency key. A new operation advances exactly one side of its
 * replica component with `GREATEST(existing, incoming)`; totals are then recomputed from the
 * components, never incremented. That is what makes reordered or replayed uploads converge.
 */

interface LoyaltyEventRow {
  readonly customer_id: string | null;
  readonly event_type: string;
  readonly payload: unknown;
}

export class PostgresLoyaltyRepository implements LoyaltyRepository {
  readonly #database: Database;

  constructor(database: Database) {
    this.#database = database;
  }

  mergeOperation(operationEventId: string): Promise<LoyaltyMergeResult> {
    return this.#database.withTransaction(async (client) => {
      const operation = await this.#loadOperation(client, operationEventId);

      assertOperation(operation);

      const inserted = await client.query(
        `INSERT INTO loyalty_operations (
           operation_event_id, customer_id, replica_id, operation_type, points,
           cumulative_component_after
         ) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (operation_event_id) DO NOTHING
         RETURNING operation_event_id`,
        [
          operation.operationEventId,
          operation.customerId,
          operation.replicaId,
          operation.type,
          operation.points.toString(),
          operation.cumulativeComponentAfter.toString(),
        ],
      );
      const applied = (inserted.rowCount ?? 0) > 0;

      if (applied) {
        // The column name comes from a two-value literal branch, never from caller input.
        const column = operation.type === 'EARN' ? 'earned_component' : 'burned_component';

        await client.query(
          `INSERT INTO loyalty_counter_components (customer_id, replica_id, ${column})
           VALUES ($1, $2, $3)
           ON CONFLICT (customer_id, replica_id) DO UPDATE
             SET ${column} = GREATEST(loyalty_counter_components.${column}, EXCLUDED.${column}),
                 updated_at = now()`,
          [
            operation.customerId,
            operation.replicaId,
            operation.cumulativeComponentAfter.toString(),
          ],
        );
      }

      const totals = await client.query<{ earned: string; burned: string }>(
        `SELECT COALESCE(SUM(earned_component), 0)::text AS earned,
                COALESCE(SUM(burned_component), 0)::text AS burned
           FROM loyalty_counter_components
          WHERE customer_id = $1`,
        [operation.customerId],
      );
      const earned = BigInt(totals.rows[0]?.earned ?? '0');
      const burned = BigInt(totals.rows[0]?.burned ?? '0');
      const balance = earned - burned;
      const hasDebt = balance < 0n;
      const spendable = balance > 0n ? balance : 0n;

      await client.query(
        `INSERT INTO loyalty_balances (
           customer_id, earned_total, burned_total, balance_points, has_debt, updated_at
         ) VALUES ($1, $2, $3, $4, $5, now())
         ON CONFLICT (customer_id) DO UPDATE
           SET earned_total = EXCLUDED.earned_total,
               burned_total = EXCLUDED.burned_total,
               balance_points = EXCLUDED.balance_points,
               has_debt = EXCLUDED.has_debt,
               updated_at = now()`,
        [operation.customerId, earned.toString(), burned.toString(), balance.toString(), hasDebt],
      );

      return {
        customerId: operation.customerId,
        earnedTotal: earned.toString(),
        burnedTotal: burned.toString(),
        balancePoints: balance.toString(),
        hasDebt,
        spendablePoints: spendable.toString(),
        applied,
      };
    });
  }

  async getBalance(customerId: string): Promise<LoyaltyMergeResult> {
    const result = await this.#database.pool.query<{
      earned_total: string;
      burned_total: string;
      balance_points: string;
      has_debt: boolean;
    }>(
      `SELECT earned_total::text AS earned_total,
              burned_total::text AS burned_total,
              balance_points::text AS balance_points,
              has_debt
         FROM loyalty_balances
        WHERE customer_id = $1`,
      [customerId],
    );
    const row = result.rows[0];
    const balance = BigInt(row?.balance_points ?? '0');

    return {
      customerId,
      earnedTotal: row?.earned_total ?? '0',
      burnedTotal: row?.burned_total ?? '0',
      balancePoints: balance.toString(),
      hasDebt: row?.has_debt ?? false,
      spendablePoints: (balance > 0n ? balance : 0n).toString(),
      applied: false,
    };
  }

  async #loadOperation(client: PoolClient, operationEventId: string): Promise<LoyaltyOperation> {
    const result = await client.query<LoyaltyEventRow>(
      `SELECT customer_id, event_type, payload
         FROM pos_events
        WHERE event_id = $1`,
      [operationEventId],
    );
    const event = result.rows[0];

    if (event === undefined) {
      throw new AppError('EVENT_NOT_FOUND', `Event ${operationEventId} does not exist`);
    }

    const type = loyaltyTypeOf(event.event_type);

    if (event.customer_id === null) {
      throw new AppError('VALIDATION_ERROR', 'A loyalty event must name a customer', {
        details: { field: 'customer_id' },
      });
    }

    const payload = asRecord(event.payload);

    return {
      operationEventId,
      customerId: event.customer_id,
      replicaId: requiredText(payload, 'replicaId'),
      type,
      points: requiredPoints(payload, 'points'),
      cumulativeComponentAfter: requiredPoints(payload, 'cumulativeComponentAfter'),
    };
  }
}

function loyaltyTypeOf(eventType: string): LoyaltyOperationType {
  if (eventType === 'loyalty_earn') {
    return 'EARN';
  }

  if (eventType === 'loyalty_burn') {
    return 'BURN';
  }

  throw new AppError('VALIDATION_ERROR', `${eventType} is not a loyalty operation`, {
    details: { field: 'event_type' },
  });
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new AppError('VALIDATION_ERROR', 'The loyalty event payload is not an object', {
      details: { field: 'payload' },
    });
  }

  return value as Record<string, unknown>;
}

function requiredText(payload: Record<string, unknown>, field: string): string {
  const value = payload[field];

  if (typeof value !== 'string' || value.length === 0) {
    throw new AppError('VALIDATION_ERROR', `The loyalty payload has no ${field}`, {
      details: { field: `payload.${field}` },
    });
  }

  return value;
}

function requiredPoints(payload: Record<string, unknown>, field: string): bigint {
  const value = requiredText(payload, field);

  if (!/^(0|[1-9]\d*)$/.test(value)) {
    throw new AppError(
      'VALIDATION_ERROR',
      `The loyalty payload ${field} is not a decimal integer`,
      {
        details: { field: `payload.${field}` },
      },
    );
  }

  return BigInt(value);
}
