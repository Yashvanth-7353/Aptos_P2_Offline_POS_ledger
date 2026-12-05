import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createLogger } from '../../../shared/logging/logger.js';
import {
  createScratchDatabase,
  databaseUrlFromEnvironment,
  describeDatabaseTarget,
  probePostgres,
  runRepositoryMigrations,
  type ScratchDatabase,
} from '../../../shared/db/testing/scratch-database.js';
import { PostgresLoyaltyRepository } from './postgres-loyalty-repository.js';

/**
 * Loyalty PN-counter convergence against real PostgreSQL (T026).
 *
 * Proven here: the merge derives every field from the stored event payload, the 500 - 300 - 300
 * example reaches -100 regardless of upload order, a replayed operation does not change the
 * result, and a later 150 earning leaves 50 spendable.
 */
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const logger = createLogger({ level: 'silent', environment: 'test' });
const STORE_ID = 'STORE-LOYALTY';
const TERMINAL_ID = 'TERMINAL-LOYALTY';
const BATCH_ID = '018f0000-0000-7000-8000-000000001001';

const probe = await probePostgres();

if (!probe.available) {
  console.warn(
    `PostgreSQL is not reachable at ${describeDatabaseTarget(databaseUrlFromEnvironment())}; skipping loyalty integration tests (${probe.reason ?? 'unknown reason'}). Start it with "docker compose up -d postgres".`,
  );
}

const describeLoyalty = probe.available ? describe : describe.skip;

let sequenceCounter = 0;
let eventCounter = 0;

describeLoyalty('loyalty convergence', () => {
  let scratch: ScratchDatabase;
  let repository: PostgresLoyaltyRepository;

  beforeAll(async () => {
    scratch = await createScratchDatabase(logger);
    await runRepositoryMigrations(scratch.database, logger);
    await seed(scratch);
    repository = new PostgresLoyaltyRepository(scratch.database);
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  it('converges the 500 - 300 - 300 example to -100', async () => {
    const customerId = 'CUSTOMER-DEBT';
    const ops = await threeOperations(scratch, customerId);
    await repository.mergeOperation(ops[0]);
    await repository.mergeOperation(ops[1]);
    const result = await repository.mergeOperation(ops[2]);

    expect(result).toMatchObject({
      customerId,
      earnedTotal: '500',
      burnedTotal: '600',
      balancePoints: '-100',
      hasDebt: true,
      spendablePoints: '0',
      applied: true,
    });
    expect((await repository.getBalance(customerId)).balancePoints).toBe('-100');
  });

  it('reaches the same balance when the operations arrive in reverse order', async () => {
    const customerId = 'CUSTOMER-REVERSED';
    const ops = await threeOperations(scratch, customerId);

    for (const operationEventId of [...ops].reverse()) {
      await repository.mergeOperation(operationEventId);
    }

    expect((await repository.getBalance(customerId)).balancePoints).toBe('-100');
  });

  it('derives customer, replica, points and component from the stored payload', async () => {
    const customerId = 'CUSTOMER-DERIVED';
    const eventId = await createEvent(scratch, customerId, 'replica-stored', 'EARN', 500, 500);

    const result = await repository.mergeOperation(eventId);
    const stored = await scratch.database.pool.query<{
      customer_id: string;
      replica_id: string;
      operation_type: string;
      points: string;
      cumulative_component_after: string;
    }>(
      `SELECT customer_id, replica_id, operation_type, points,
              cumulative_component_after::text AS cumulative_component_after
         FROM loyalty_operations
        WHERE operation_event_id = $1`,
      [eventId],
    );

    expect(result).toMatchObject({ customerId, earnedTotal: '500', balancePoints: '500' });
    expect(stored.rows[0]).toEqual({
      customer_id: customerId,
      replica_id: 'replica-stored',
      operation_type: 'EARN',
      points: '500',
      cumulative_component_after: '500',
    });
  });

  it('does not change the balance when an operation is replayed', async () => {
    const customerId = 'CUSTOMER-REPLAY';
    const ops = await threeOperations(scratch, customerId);
    const earn = ops[0];

    await repository.mergeOperation(earn);
    const replay = await repository.mergeOperation(earn);

    expect(replay.applied).toBe(false);
    expect(replay.balancePoints).toBe('500');
    expect(replay.earnedTotal).toBe('500');
  });

  it('leaves 50 spendable after a later earning offsets the debt', async () => {
    const customerId = 'CUSTOMER-RECOVERY';
    const ops = await threeOperations(scratch, customerId);

    for (const operationEventId of ops) {
      await repository.mergeOperation(operationEventId);
    }

    const later = await createEvent(scratch, customerId, 'replica-d', 'EARN', 150, 150);
    const result = await repository.mergeOperation(later);

    expect(result).toMatchObject({
      earnedTotal: '650',
      burnedTotal: '600',
      balancePoints: '50',
      hasDebt: false,
      spendablePoints: '50',
    });
  });

  it('refuses an event that is not a loyalty operation', async () => {
    const eventId = await createEvent(
      scratch,
      'CUSTOMER-SALE',
      'replica-a',
      'EARN',
      10,
      10,
      'sale',
    );

    await expect(repository.mergeOperation(eventId)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
  });

  it('reports an unknown event as not found', async () => {
    await expect(
      repository.mergeOperation('018f0000-0000-7000-8000-000000009999'),
    ).rejects.toMatchObject({ code: 'EVENT_NOT_FOUND' });
  });

  it('reports zero for a customer with no operations', async () => {
    expect(await repository.getBalance('CUSTOMER-NONE')).toEqual({
      customerId: 'CUSTOMER-NONE',
      earnedTotal: '0',
      burnedTotal: '0',
      balancePoints: '0',
      hasDebt: false,
      spendablePoints: '0',
      applied: false,
    });
  });
});

async function threeOperations(
  scratch: ScratchDatabase,
  customerId: string,
): Promise<[string, string, string]> {
  return [
    await createEvent(scratch, customerId, 'replica-a', 'EARN', 500, 500),
    await createEvent(scratch, customerId, 'replica-b', 'BURN', 300, 300),
    await createEvent(scratch, customerId, 'replica-c', 'BURN', 300, 300),
  ];
}

async function createEvent(
  scratch: ScratchDatabase,
  customerId: string,
  replicaId: string,
  type: 'EARN' | 'BURN',
  points: number,
  cumulativeComponentAfter: number,
  eventTypeOverride?: string,
): Promise<string> {
  sequenceCounter += 1;
  eventCounter += 1;
  const eventId = `018f0000-0000-7000-8000-${String(1100 + eventCounter).padStart(12, '0')}`;
  const eventType = eventTypeOverride ?? (type === 'EARN' ? 'loyalty_earn' : 'loyalty_burn');
  const payload = {
    replicaId,
    points: String(points),
    cumulativeComponentAfter: String(cumulativeComponentAfter),
  };

  await scratch.database.withTransaction(async (client) => {
    await client.query(
      `INSERT INTO pos_events (
         event_id, terminal_id, store_id, batch_id, terminal_sequence, schema_version,
         event_type, occurred_at, currency_code, amount_minor, customer_id, payload,
         payload_sha256
       ) VALUES ($1, $2, $3, $4, $5, 1, $6, '2026-12-05T12:00:00Z', NULL, NULL, $7, $8::jsonb, $9)`,
      [
        eventId,
        TERMINAL_ID,
        STORE_ID,
        BATCH_ID,
        String(sequenceCounter),
        eventType,
        customerId,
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

async function seed(scratch: ScratchDatabase): Promise<void> {
  await scratch.database.withTransaction(async (client) => {
    await client.query(
      `INSERT INTO stores (store_id, name, timezone, business_day_cutoff, currency_code, status)
       VALUES ($1, 'Loyalty store', 'America/New_York', '02:00', 'USD', 'ACTIVE')`,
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
