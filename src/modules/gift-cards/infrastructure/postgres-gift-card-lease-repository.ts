import { createHash, randomUUID } from 'node:crypto';

import type { PoolClient } from 'pg';

import type { Database } from '../../../shared/db/database.js';
import { AppError } from '../../../shared/errors/app-error.js';
import type { GiftCardStatus } from '../domain/gift-card-redemption.js';
import {
  assertLeaseAllocationAllowed,
  OFFLINE_LEASE_TTL_SECONDS,
} from '../domain/lease-allocation.js';
import {
  LEASE_CLAIM_VERSION,
  signLeaseClaim,
  verifyLeaseToken,
  type LeaseClaim,
} from '../domain/lease-claim.js';
import type {
  AllocateLeaseCommand,
  GiftCardLeaseRepository,
  LeaseAllocation,
} from '../application/gift-card-lease-repository.js';

/**
 * Offline lease allocation against PostgreSQL (T024; ADR-015).
 *
 * Lock order is card row, then the terminal row, then reads of existing leases. Two allocations for
 * one card serialise on the card; two allocations for one terminal serialise on the terminal, which
 * also makes the fencing epoch a monotonic per-terminal counter. No process-local state is involved,
 * so several API replicas behave exactly like several connections.
 */

interface CardRow {
  readonly card_id: string;
  readonly currency_code: string;
  readonly balance_minor: string;
  readonly status: GiftCardStatus;
  readonly max_offline_overdraft_minor: string;
}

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

export interface PostgresGiftCardLeaseOptions {
  /** Environment-provided HMAC key; configuration already rejects short keys. */
  readonly secret: string;
}

export class PostgresGiftCardLeaseRepository implements GiftCardLeaseRepository {
  readonly #database: Database;
  readonly #secret: string;

  constructor(database: Database, options: PostgresGiftCardLeaseOptions) {
    this.#database = database;
    this.#secret = options.secret;
  }

  allocate(command: AllocateLeaseCommand): Promise<LeaseAllocation> {
    return this.#database.withTransaction(async (client) => {
      const card = await lockCard(client, command.cardId);
      await assertTerminalBelongsToStore(client, command);
      await lockTerminal(client, command.terminalId);

      const fencingEpoch = await nextFencingEpoch(client, command.terminalId);
      const outstanding = await outstandingRights(client, command.cardId);
      const terminalOutstanding = await terminalOutstandingRights(
        client,
        command.cardId,
        command.terminalId,
      );
      const riskLimit = BigInt(card.max_offline_overdraft_minor);

      assertLeaseAllocationAllowed({
        cardStatus: card.status,
        cardCurrencyCode: card.currency_code,
        requestCurrencyCode: command.currencyCode,
        balanceMinor: BigInt(card.balance_minor),
        riskLimitMinor: riskLimit,
        outstandingRightsMinor: outstanding,
        terminalOutstandingRightsMinor: terminalOutstanding,
        requestedMinor: command.requestedAmountMinor,
        // ADR-015's worked example uses the same $25 as per-lease and per-terminal cap.
        perLeaseCapMinor: riskLimit,
        perTerminalCapMinor: riskLimit,
      });

      const issuedAt = new Date();
      const expiresAt = new Date(issuedAt.getTime() + OFFLINE_LEASE_TTL_SECONDS * 1_000);
      const leaseId = randomUUID();
      const claim: LeaseClaim = {
        version: LEASE_CLAIM_VERSION,
        leaseId,
        cardId: command.cardId,
        storeId: command.storeId,
        terminalId: command.terminalId,
        currencyCode: command.currencyCode,
        authorizedMinor: command.requestedAmountMinor.toString(),
        issuedAt: issuedAt.toISOString(),
        expiresAt: expiresAt.toISOString(),
        fencingEpoch: fencingEpoch.toString(),
      };
      const token = signLeaseClaim(claim, this.#secret);
      const tokenSha256 = createHash('sha256').update(token, 'utf8').digest('hex');

      await client.query(
        `INSERT INTO gift_card_leases (
           lease_id, card_id, store_id, terminal_id, currency_code, authorized_minor, status,
           fencing_epoch, issued_at, expires_at, token_hash
         ) VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE', $7, $8, $9, $10)`,
        [
          leaseId,
          command.cardId,
          command.storeId,
          command.terminalId,
          command.currencyCode,
          command.requestedAmountMinor.toString(),
          fencingEpoch.toString(),
          issuedAt,
          expiresAt,
          tokenSha256,
        ],
      );

      return {
        leaseId,
        cardId: command.cardId,
        storeId: command.storeId,
        terminalId: command.terminalId,
        currencyCode: command.currencyCode,
        authorizedMinor: claim.authorizedMinor,
        fencingEpoch: claim.fencingEpoch,
        issuedAt: claim.issuedAt,
        expiresAt: claim.expiresAt,
        token,
        tokenSha256,
      };
    });
  }

  async verifyClaim(token: string, now: Date = new Date()): Promise<LeaseClaim> {
    const claim = verifyLeaseToken(token, this.#secret, now);
    const result = await this.#database.withConnection((client) =>
      client.query<LeaseRow>(
        `SELECT lease_id, card_id, store_id, terminal_id, currency_code,
                authorized_minor::text AS authorized_minor, status,
                fencing_epoch::text AS fencing_epoch
           FROM gift_card_leases
          WHERE lease_id = $1`,
        [claim.leaseId],
      ),
    );
    const lease = result.rows[0];

    if (lease === undefined) {
      throw new AppError('LEASE_CLAIM_INVALID', 'The lease named by the claim does not exist');
    }

    if (lease.status !== 'ACTIVE' && lease.status !== 'RECONCILING') {
      throw new AppError(
        'LEASE_ALREADY_CLOSED',
        `Lease ${claim.leaseId} is ${lease.status} and cannot be presented`,
      );
    }

    const matches =
      lease.card_id === claim.cardId &&
      lease.store_id === claim.storeId &&
      lease.terminal_id === claim.terminalId &&
      lease.currency_code === claim.currencyCode &&
      lease.authorized_minor === claim.authorizedMinor &&
      lease.fencing_epoch === claim.fencingEpoch;

    if (!matches) {
      throw new AppError(
        'LEASE_CLAIM_INVALID',
        'The lease claim does not match the stored lease or its fencing epoch',
      );
    }

    return claim;
  }
}

async function lockCard(client: PoolClient, cardId: string): Promise<CardRow> {
  const result = await client.query<CardRow>(
    `SELECT card_id, currency_code, balance_minor::text AS balance_minor, status,
            max_offline_overdraft_minor::text AS max_offline_overdraft_minor
       FROM gift_cards
      WHERE card_id = $1
      FOR UPDATE`,
    [cardId],
  );
  const card = result.rows[0];

  if (card === undefined) {
    throw new AppError('GIFT_CARD_NOT_FOUND', `Gift card ${cardId} does not exist`);
  }

  return card;
}

async function assertTerminalBelongsToStore(
  client: PoolClient,
  command: AllocateLeaseCommand,
): Promise<void> {
  const result = await client.query<{ terminal_id: string }>(
    `SELECT terminal_id
       FROM terminals
      WHERE terminal_id = $1 AND store_id = $2 AND status = 'ACTIVE'`,
    [command.terminalId, command.storeId],
  );

  if (result.rows[0] === undefined) {
    throw new AppError(
      'TERMINAL_NOT_AUTHORIZED_FOR_STORE',
      'The terminal is not active for this store',
    );
  }
}

/** Serialises allocations for one terminal so its fencing epoch never repeats. */
function lockTerminal(client: PoolClient, terminalId: string): Promise<unknown> {
  return client.query('SELECT terminal_id FROM terminals WHERE terminal_id = $1 FOR UPDATE', [
    terminalId,
  ]);
}

function nextFencingEpoch(client: PoolClient, terminalId: string): Promise<bigint> {
  return client
    .query<{ epoch: string }>(
      `SELECT (COALESCE(MAX(fencing_epoch), 0) + 1)::text AS epoch
         FROM gift_card_leases
        WHERE terminal_id = $1`,
      [terminalId],
    )
    .then((result) => BigInt(result.rows[0]?.epoch ?? '1'));
}

function outstandingRights(client: PoolClient, cardId: string): Promise<bigint> {
  return client
    .query<{ total: string }>(
      `SELECT COALESCE(SUM(authorized_minor), 0)::text AS total
         FROM gift_card_leases
        WHERE card_id = $1 AND status IN ('ACTIVE', 'RECONCILING')`,
      [cardId],
    )
    .then((result) => BigInt(result.rows[0]?.total ?? '0'));
}

function terminalOutstandingRights(
  client: PoolClient,
  cardId: string,
  terminalId: string,
): Promise<bigint> {
  return client
    .query<{ total: string }>(
      `SELECT COALESCE(SUM(authorized_minor), 0)::text AS total
         FROM gift_card_leases
        WHERE card_id = $1 AND terminal_id = $2 AND status IN ('ACTIVE', 'RECONCILING')`,
      [cardId, terminalId],
    )
    .then((result) => BigInt(result.rows[0]?.total ?? '0'));
}
