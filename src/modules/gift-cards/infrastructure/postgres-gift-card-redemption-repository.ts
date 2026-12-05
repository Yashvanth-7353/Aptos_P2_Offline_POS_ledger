import { randomUUID } from 'node:crypto';

import type { PoolClient } from 'pg';

import type { Database } from '../../../shared/db/database.js';
import { AppError } from '../../../shared/errors/app-error.js';
import {
  assertOnlineRedemptionAllowed,
  assertPositiveRedemptionAmount,
  type GiftCardStatus,
} from '../domain/gift-card-redemption.js';
import type {
  GiftCardRedemptionRepository,
  GiftCardRedemptionStatus,
  OnlineRedemptionCommand,
  OnlineRedemptionReceipt,
} from '../application/gift-card-redemption-repository.js';

/**
 * Online gift-card redemption against PostgreSQL (T023; ADR-015, ADR-017).
 *
 * One transaction does all of it: lock the card row, validate the source event, detect a retry,
 * sum unclosed lease escrow, check spendable balance, debit the card, and append one immutable
 * redemption and ledger entry. The `FOR UPDATE` on `gift_cards` is the concurrency control — two
 * requests for one card serialise in the database, so no process-local lock is involved and two
 * API replicas behave the same as two connections.
 */

interface CardRow {
  readonly currency_code: string;
  readonly balance_minor: string;
  readonly status: GiftCardStatus;
}

interface EventRow {
  readonly event_type: string;
  readonly terminal_id: string;
  readonly store_id: string;
  readonly gift_card_id: string | null;
  readonly currency_code: string | null;
  readonly amount_minor: string | null;
}

interface ExistingRedemptionRow {
  readonly card_id: string;
  readonly store_id: string;
  readonly terminal_id: string;
  readonly currency_code: string;
  readonly amount_minor: string;
  readonly status: GiftCardRedemptionStatus;
  readonly created_at: Date;
}

export class PostgresGiftCardRedemptionRepository implements GiftCardRedemptionRepository {
  readonly #database: Database;

  constructor(database: Database) {
    this.#database = database;
  }

  async redeem(command: OnlineRedemptionCommand): Promise<OnlineRedemptionReceipt> {
    // A non-positive amount is malformed input, not a payload conflict; reject it before any read.
    assertPositiveRedemptionAmount(command.amountMinor);

    return this.#database.withTransaction(async (client) => {
      const card = await lockCard(client, command.cardId);
      await assertSourceEvent(client, command);

      const existing = await findRedemption(client, command.redemptionEventId);

      if (existing !== undefined) {
        assertSameRedemption(existing, command);

        return {
          cardId: card.card_id,
          redemptionEventId: command.redemptionEventId,
          status: existing.status,
          currencyCode: existing.currency_code,
          amountMinor: existing.amount_minor,
          remainingBalanceMinor: card.balance_minor,
          appliedAt: existing.created_at.toISOString(),
          duplicate: true,
        };
      }

      const encumbered = await activeLeaseAuthorizations(client, command.cardId);
      const remainingBalance = assertOnlineRedemptionAllowed({
        cardStatus: card.status,
        cardCurrencyCode: card.currency_code,
        requestCurrencyCode: command.currencyCode,
        balanceMinor: BigInt(card.balance_minor),
        activeLeaseAuthorizationsMinor: encumbered,
        amountMinor: command.amountMinor,
      });

      await client.query(
        `UPDATE gift_cards
            SET balance_minor = $2,
                version = version + 1,
                updated_at = now()
          WHERE card_id = $1`,
        [command.cardId, remainingBalance.toString()],
      );

      const redemption = await client.query<{ created_at: Date }>(
        `INSERT INTO gift_card_redemptions (
           redemption_event_id, card_id, lease_id, store_id, terminal_id, currency_code,
           amount_minor, mode, status
         ) VALUES ($1, $2, NULL, $3, $4, $5, $6, 'ONLINE', 'APPLIED')
         RETURNING created_at`,
        [
          command.redemptionEventId,
          command.cardId,
          command.storeId,
          command.terminalId,
          command.currencyCode,
          command.amountMinor.toString(),
        ],
      );

      await client.query(
        `INSERT INTO gift_card_ledger_entries (
           entry_id, card_id, source_event_id, entry_type, delta_minor, currency_code
         ) VALUES ($1, $2, $3, 'ONLINE_REDEMPTION', $4, $5)`,
        [
          randomUUID(),
          command.cardId,
          command.redemptionEventId,
          (0n - command.amountMinor).toString(),
          command.currencyCode,
        ],
      );

      return {
        cardId: command.cardId,
        redemptionEventId: command.redemptionEventId,
        status: 'APPLIED',
        currencyCode: command.currencyCode,
        amountMinor: command.amountMinor.toString(),
        remainingBalanceMinor: remainingBalance.toString(),
        appliedAt: (redemption.rows[0]?.created_at ?? new Date()).toISOString(),
        duplicate: false,
      };
    });
  }
}

async function lockCard(
  client: PoolClient,
  cardId: string,
): Promise<CardRow & { card_id: string }> {
  const result = await client.query<CardRow & { card_id: string }>(
    `SELECT card_id, currency_code, balance_minor::text AS balance_minor, status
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

/**
 * The redemption is keyed by the ingested event, so the event must exist and say exactly what the
 * command claims. Without this check a caller could debit one amount while the audit trail says
 * another.
 */
async function assertSourceEvent(
  client: PoolClient,
  command: OnlineRedemptionCommand,
): Promise<void> {
  const result = await client.query<EventRow>(
    `SELECT event_type, terminal_id, store_id, gift_card_id, currency_code,
            amount_minor::text AS amount_minor
       FROM pos_events
      WHERE event_id = $1`,
    [command.redemptionEventId],
  );
  const event = result.rows[0];

  if (event === undefined) {
    throw new AppError(
      'EVENT_NOT_FOUND',
      `Redemption event ${command.redemptionEventId} does not exist`,
    );
  }

  const matches =
    event.event_type === 'giftcard_redeem' &&
    event.terminal_id === command.terminalId &&
    event.store_id === command.storeId &&
    event.gift_card_id === command.cardId &&
    event.currency_code === command.currencyCode &&
    event.amount_minor === command.amountMinor.toString();

  if (!matches) {
    throw new AppError(
      'EVENT_ID_PAYLOAD_CONFLICT',
      'The redemption command does not match the stored source event',
      { details: { field: 'redemptionEventId' } },
    );
  }
}

function findRedemption(
  client: PoolClient,
  redemptionEventId: string,
): Promise<ExistingRedemptionRow | undefined> {
  return client
    .query<ExistingRedemptionRow>(
      `SELECT card_id, store_id, terminal_id, currency_code, amount_minor::text AS amount_minor,
              status, created_at
         FROM gift_card_redemptions
        WHERE redemption_event_id = $1`,
      [redemptionEventId],
    )
    .then((result) => result.rows[0]);
}

/** A retry must be the same redemption; a changed payload under one event ID is a conflict. */
function assertSameRedemption(
  existing: ExistingRedemptionRow,
  command: OnlineRedemptionCommand,
): void {
  const same =
    existing.card_id === command.cardId &&
    existing.store_id === command.storeId &&
    existing.terminal_id === command.terminalId &&
    existing.currency_code === command.currencyCode &&
    existing.amount_minor === command.amountMinor.toString();

  if (!same) {
    throw new AppError(
      'EVENT_ID_PAYLOAD_CONFLICT',
      'The redemption event was already applied with different content',
      { details: { field: 'redemptionEventId' } },
    );
  }
}

/** ADR-015 `R`: leases are fully encumbered until they are safely closed or fenced. */
function activeLeaseAuthorizations(client: PoolClient, cardId: string): Promise<bigint> {
  return client
    .query<{ authorized_minor: string }>(
      `SELECT COALESCE(SUM(authorized_minor), 0)::text AS authorized_minor
         FROM gift_card_leases
        WHERE card_id = $1 AND status IN ('ACTIVE', 'RECONCILING')`,
      [cardId],
    )
    .then((result) => BigInt(result.rows[0]?.authorized_minor ?? '0'));
}
