import { randomUUID } from 'node:crypto';

import type { PoolClient } from 'pg';

import type { Database } from '../../../shared/db/database.js';
import { AppError } from '../../../shared/errors/app-error.js';
import { verifyLeaseToken, type LeaseClaim } from '../domain/lease-claim.js';
import type {
  LeaseReconciliationRepository,
  LeaseReconciliationResult,
  ReconcileLeaseCommand,
} from '../application/lease-reconciliation-repository.js';

/**
 * Central offline-lease reconciliation (T025; ADR-015, ADR-017).
 *
 * Lock order is the card row first, then the lease row — the same order allocation and online
 * redemption use for the card, so a reconcile cannot deadlock with either. Everything commits in one
 * transaction: the debits, the immutable redemptions and ledger entries, the applied event states,
 * the closed lease (which releases unused authority) and any overdrawn flag.
 *
 * Idempotency is two-layered: a redemption event ID has one redemption row and one ledger entry, and
 * a second reconcile of a CLOSED lease is a read that verifies the recorded outcome instead of
 * applying anything again.
 */

interface LeaseRow {
  readonly lease_id: string;
  readonly card_id: string;
  readonly store_id: string;
  readonly terminal_id: string;
  readonly currency_code: string;
  readonly authorized_minor: string;
  readonly status: string;
  readonly fencing_epoch: string;
}

interface EventRow {
  readonly event_id: string;
  readonly event_type: string;
  readonly terminal_id: string;
  readonly store_id: string;
  readonly gift_card_id: string | null;
  readonly currency_code: string | null;
  readonly amount_minor: string | null;
  readonly payload: Record<string, unknown>;
}

interface ExistingRedemptionRow {
  readonly redemption_event_id: string;
  readonly lease_id: string | null;
  readonly amount_minor: string;
}

export interface PostgresLeaseReconciliationOptions {
  readonly secret: string;
}

export class PostgresLeaseReconciliationRepository implements LeaseReconciliationRepository {
  readonly #database: Database;
  readonly #secret: string;

  constructor(database: Database, options: PostgresLeaseReconciliationOptions) {
    this.#database = database;
    this.#secret = options.secret;
  }

  async reconcile(command: ReconcileLeaseCommand): Promise<LeaseReconciliationResult> {
    const claim = verifyLeaseToken(command.token, this.#secret);
    assertCommandMatchesClaim(command, claim);

    const uniqueRedemptions = assertUniqueRedemptions(command.redemptions);

    return this.#database.withTransaction(async (client) => {
      const cardId = await leaseCardId(client, command.leaseId);
      await lockCard(client, cardId);
      const lease = await lockLease(client, command.leaseId);

      assertClaimMatchesLease(claim, lease);

      const existing = await existingRedemptions(
        client,
        uniqueRedemptions.map((redemption) => redemption.redemptionEventId),
      );

      if (lease.status === 'CLOSED') {
        return replayClosedLease(client, command, lease, existing);
      }

      if (lease.status !== 'ACTIVE' && lease.status !== 'RECONCILING') {
        throw new AppError(
          'LEASE_ALREADY_CLOSED',
          `Lease ${command.leaseId} is ${lease.status} and cannot be reconciled`,
        );
      }

      const events = await loadEvents(client, command);

      const appliedForLease = await appliedSpendForLease(client, command.leaseId);
      const newRedemptions = uniqueRedemptions.filter(
        (redemption) => !existing.has(redemption.redemptionEventId),
      );
      const newSpend = newRedemptions.reduce(
        (total, redemption) => total + redemption.amountMinor,
        0n,
      );
      const totalSpend = appliedForLease + newSpend;

      if (totalSpend > BigInt(lease.authorized_minor)) {
        throw new AppError(
          'BUSINESS_RULE_VIOLATION',
          'The redemption total exceeds the lease authorization',
          {
            details: {
              authorizedMinor: lease.authorized_minor,
              requestedTotalMinor: totalSpend.toString(),
            },
          },
        );
      }

      for (const redemption of newRedemptions) {
        const event = events.get(redemption.redemptionEventId);

        if (event === undefined) {
          throw new AppError(
            'EVENT_NOT_FOUND',
            `Redemption event ${redemption.redemptionEventId} has not been ingested`,
            { details: { field: 'redemptions' } },
          );
        }

        await applyRedemption(client, command, lease, event, redemption.amountMinor);
      }

      await client.query(
        `UPDATE gift_card_leases
            SET status = 'CLOSED',
                closed_at = now(),
                final_spend_minor = $2
          WHERE lease_id = $1`,
        [command.leaseId, totalSpend.toString()],
      );

      const balance = await cardBalance(client, lease.card_id);
      const overdrawn = balance < 0n;

      if (overdrawn) {
        await client.query(
          "UPDATE gift_cards SET status = 'OVERDRAWN', updated_at = now() WHERE card_id = $1 AND status <> 'CLOSED'",
          [lease.card_id],
        );
      }

      return resultFor({
        lease,
        status: 'CLOSED',
        appliedCount: newRedemptions.length,
        duplicateCount: uniqueRedemptions.length - newRedemptions.length,
        totalSpend,
        balance,
      });
    });
  }
}

function assertCommandMatchesClaim(command: ReconcileLeaseCommand, claim: LeaseClaim): void {
  const matches =
    claim.leaseId === command.leaseId &&
    claim.storeId === command.storeId &&
    claim.terminalId === command.terminalId;

  if (!matches) {
    throw new AppError('LEASE_CLAIM_INVALID', 'The reconciliation does not match the lease claim', {
      details: { field: 'leaseId' },
    });
  }
}

function assertUniqueRedemptions(
  redemptions: ReconcileLeaseCommand['redemptions'],
): ReconcileLeaseCommand['redemptions'] {
  const seen = new Set<string>();

  for (const redemption of redemptions) {
    if (redemption.amountMinor <= 0n) {
      throw new AppError('VALIDATION_ERROR', 'Each redemption amount must be positive', {
        details: { field: 'redemptions' },
      });
    }

    if (seen.has(redemption.redemptionEventId)) {
      throw new AppError('VALIDATION_ERROR', 'Redemption event IDs must be unique', {
        details: { field: 'redemptions' },
      });
    }

    seen.add(redemption.redemptionEventId);
  }

  return redemptions;
}

function assertClaimMatchesLease(claim: LeaseClaim, lease: LeaseRow): void {
  const same =
    claim.cardId === lease.card_id &&
    claim.storeId === lease.store_id &&
    claim.terminalId === lease.terminal_id &&
    claim.currencyCode === lease.currency_code &&
    claim.authorizedMinor === lease.authorized_minor &&
    claim.fencingEpoch === lease.fencing_epoch;

  if (!same) {
    throw new AppError('LEASE_CLAIM_INVALID', 'The lease claim no longer matches the stored lease');
  }
}

async function leaseCardId(client: PoolClient, leaseId: string): Promise<string> {
  const result = await client.query<{ card_id: string }>(
    'SELECT card_id FROM gift_card_leases WHERE lease_id = $1',
    [leaseId],
  );
  const row = result.rows[0];

  if (row === undefined) {
    throw new AppError('LEASE_CLAIM_INVALID', `Lease ${leaseId} does not exist`);
  }

  return row.card_id;
}

function lockCard(client: PoolClient, cardId: string): Promise<unknown> {
  return client.query('SELECT card_id FROM gift_cards WHERE card_id = $1 FOR UPDATE', [cardId]);
}

async function lockLease(client: PoolClient, leaseId: string): Promise<LeaseRow> {
  const result = await client.query<LeaseRow>(
    `SELECT lease_id, card_id, store_id, terminal_id, currency_code,
            authorized_minor::text AS authorized_minor, status,
            fencing_epoch::text AS fencing_epoch
       FROM gift_card_leases
      WHERE lease_id = $1
      FOR UPDATE`,
    [leaseId],
  );
  const lease = result.rows[0];

  if (lease === undefined) {
    throw new AppError('LEASE_CLAIM_INVALID', `Lease ${leaseId} does not exist`);
  }

  return lease;
}

async function existingRedemptions(
  client: PoolClient,
  eventIds: readonly string[],
): Promise<Map<string, ExistingRedemptionRow>> {
  if (eventIds.length === 0) {
    return new Map();
  }

  const result = await client.query<ExistingRedemptionRow>(
    `SELECT redemption_event_id, lease_id, amount_minor::text AS amount_minor
       FROM gift_card_redemptions
      WHERE redemption_event_id = ANY($1::uuid[])`,
    [eventIds],
  );

  return new Map(result.rows.map((row) => [row.redemption_event_id, row]));
}

async function loadEvents(
  client: PoolClient,
  command: ReconcileLeaseCommand,
): Promise<Map<string, EventRow>> {
  const ids = command.redemptions.map((redemption) => redemption.redemptionEventId);
  const result = await client.query<EventRow>(
    `SELECT event_id, event_type, terminal_id, store_id, gift_card_id, currency_code,
            amount_minor::text AS amount_minor, payload
       FROM pos_events
      WHERE event_id = ANY($1::uuid[])`,
    [ids],
  );

  return new Map(result.rows.map((row) => [row.event_id, row]));
}

function appliedSpendForLease(client: PoolClient, leaseId: string): Promise<bigint> {
  return client
    .query<{ total: string }>(
      `SELECT COALESCE(SUM(amount_minor), 0)::text AS total
         FROM gift_card_redemptions
        WHERE lease_id = $1 AND status = 'APPLIED'`,
      [leaseId],
    )
    .then((result) => BigInt(result.rows[0]?.total ?? '0'));
}

async function applyRedemption(
  client: PoolClient,
  command: ReconcileLeaseCommand,
  lease: LeaseRow,
  event: EventRow,
  amountMinor: bigint,
): Promise<void> {
  const payload = event.payload;

  const matches =
    event.event_type === 'giftcard_redeem' &&
    event.terminal_id === command.terminalId &&
    event.store_id === command.storeId &&
    event.gift_card_id === lease.card_id &&
    event.currency_code === lease.currency_code &&
    event.amount_minor === amountMinor.toString() &&
    payload['mode'] === 'OFFLINE' &&
    payload['leaseId'] === command.leaseId;

  if (!matches) {
    throw new AppError(
      'EVENT_ID_PAYLOAD_CONFLICT',
      `Redemption event ${event.event_id} does not match the lease`,
      { details: { field: 'redemptions' } },
    );
  }

  await client.query(
    `UPDATE gift_cards
        SET balance_minor = balance_minor - $2,
            version = version + 1,
            updated_at = now()
      WHERE card_id = $1`,
    [lease.card_id, amountMinor.toString()],
  );

  await client.query(
    `INSERT INTO gift_card_redemptions (
       redemption_event_id, card_id, lease_id, store_id, terminal_id, currency_code,
       amount_minor, mode, status
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'OFFLINE', 'APPLIED')`,
    [
      event.event_id,
      lease.card_id,
      command.leaseId,
      command.storeId,
      command.terminalId,
      lease.currency_code,
      amountMinor.toString(),
    ],
  );

  await client.query(
    `INSERT INTO gift_card_ledger_entries (
       entry_id, card_id, source_event_id, entry_type, delta_minor, currency_code
     ) VALUES ($1, $2, $3, 'OFFLINE_REDEMPTION', $4, $5)`,
    [
      randomUUID(),
      lease.card_id,
      event.event_id,
      (0n - amountMinor).toString(),
      lease.currency_code,
    ],
  );

  await client.query(
    `UPDATE event_processing_state
        SET status = 'APPLIED', updated_at = now()
      WHERE event_id = $1`,
    [event.event_id],
  );
}

async function replayClosedLease(
  client: PoolClient,
  command: ReconcileLeaseCommand,
  lease: LeaseRow,
  existing: Map<string, ExistingRedemptionRow>,
): Promise<LeaseReconciliationResult> {
  const allApplied = command.redemptions.every((redemption) => {
    const row = existing.get(redemption.redemptionEventId);

    return (
      row !== undefined &&
      row.lease_id === command.leaseId &&
      row.amount_minor === redemption.amountMinor.toString()
    );
  });

  if (!allApplied) {
    throw new AppError(
      'LEASE_ALREADY_CLOSED',
      `Lease ${command.leaseId} is already closed with a different redemption set`,
    );
  }

  const totalSpend = await appliedSpendForLease(client, command.leaseId);
  const balance = await cardBalance(client, lease.card_id);

  return resultFor({
    lease,
    status: 'ALREADY_CLOSED',
    appliedCount: 0,
    duplicateCount: command.redemptions.length,
    totalSpend,
    balance,
  });
}

async function cardBalance(client: PoolClient, cardId: string): Promise<bigint> {
  const result = await client.query<{ balance: string }>(
    'SELECT balance_minor::text AS balance FROM gift_cards WHERE card_id = $1',
    [cardId],
  );

  return BigInt(result.rows[0]?.balance ?? '0');
}

function resultFor(input: {
  lease: LeaseRow;
  status: 'CLOSED' | 'ALREADY_CLOSED';
  appliedCount: number;
  duplicateCount: number;
  totalSpend: bigint;
  balance: bigint;
}): LeaseReconciliationResult {
  const authorized = BigInt(input.lease.authorized_minor);

  return {
    leaseId: input.lease.lease_id,
    status: input.status,
    appliedCount: input.appliedCount,
    duplicateCount: input.duplicateCount,
    totalSpendMinor: input.totalSpend.toString(),
    releasedAuthorityMinor: (authorized - input.totalSpend).toString(),
    remainingBalanceMinor: input.balance.toString(),
    overdrawn: input.balance < 0n,
  };
}
