import { AppError } from '../../../shared/errors/app-error.js';
import type { LocalEventRecord, LocalEventStore } from '../infrastructure/local-event-store.js';
import type { LocalDatabase } from '../infrastructure/local-database.js';
import type { LocalLease, LocalLeaseStore } from '../infrastructure/local-lease-store.js';

/**
 * Terminal-local offline spending (T025; ADR-015).
 *
 * One SQLite immediate transaction does all of it: check the lease is ACTIVE, unexpired, for this
 * terminal/card/currency, confirm the redemption ID is new, verify the spend fits the authorized
 * cap, then append the `giftcard_redeem` event (with its outbox row) and increment spent. A crash
 * cannot leave spend without an event or an event without spend.
 *
 * The redemption ID is the idempotency key. Re-presenting it returns the original outcome and
 * spends nothing, which is what makes a terminal retry after a lost response safe.
 */

export interface OfflineSpendInput {
  readonly leaseId: string;
  readonly redemptionEventId: string;
  readonly cardId: string;
  readonly storeId: string;
  readonly terminalId: string;
  readonly currencyCode: string;
  readonly amountMinor: bigint;
  readonly occurredAt: string;
}

export interface OfflineSpendResult {
  readonly duplicate: boolean;
  readonly event: LocalEventRecord;
  readonly lease: LocalLease;
  readonly spentMinor: string;
  readonly remainingMinor: string;
}

export class OfflineLeaseSpender {
  readonly #database: LocalDatabase;
  readonly #events: LocalEventStore;
  readonly #leases: LocalLeaseStore;
  readonly #now: () => Date;

  constructor(
    database: LocalDatabase,
    events: LocalEventStore,
    leases: LocalLeaseStore,
    now: () => Date = () => new Date(),
  ) {
    this.#database = database;
    this.#events = events;
    this.#leases = leases;
    this.#now = now;
  }

  spend(input: OfflineSpendInput): OfflineSpendResult {
    if (input.amountMinor <= 0n) {
      throw new AppError('VALIDATION_ERROR', 'amountMinor must be a positive integer', {
        details: { field: 'amountMinor' },
      });
    }

    return this.#database.runInTransaction(() => {
      const lease = this.#leases.get(input.leaseId);

      if (lease === undefined) {
        throw new AppError('VALIDATION_ERROR', 'The lease is not stored on this terminal', {
          details: { field: 'leaseId' },
        });
      }

      if (lease.status !== 'ACTIVE') {
        throw new AppError('LEASE_ALREADY_CLOSED', `Lease ${input.leaseId} is ${lease.status}`);
      }

      assertLeaseMatches(lease, input);

      if (Date.parse(lease.expiresAt) <= this.#now().getTime()) {
        throw new AppError('LEASE_CLAIM_INVALID', 'The lease has expired');
      }

      // A replay after a crash or a lost response must not spend again; the stored event is the
      // proof that this redemption already happened.
      if (this.#events.hasEvent(input.redemptionEventId)) {
        const event = this.#record(input, lease);

        return {
          duplicate: true,
          event,
          lease,
          spentMinor: lease.spentMinor.toString(),
          remainingMinor: (lease.authorizedMinor - lease.spentMinor).toString(),
        };
      }

      const newSpent = lease.spentMinor + input.amountMinor;

      if (newSpent > lease.authorizedMinor) {
        throw new AppError(
          'INSUFFICIENT_OFFLINE_AUTHORITY',
          'The lease has insufficient remaining authority',
          {
            details: {
              field: 'amountMinor',
              availableMinor: (lease.authorizedMinor - lease.spentMinor).toString(),
            },
          },
        );
      }

      const event = this.#record(input, lease);
      this.#leases.addSpend(lease.leaseId, newSpent);

      return {
        duplicate: false,
        event,
        lease: { ...lease, spentMinor: newSpent },
        spentMinor: newSpent.toString(),
        remainingMinor: (lease.authorizedMinor - newSpent).toString(),
      };
    });
  }

  #record(input: OfflineSpendInput, lease: LocalLease): LocalEventRecord {
    // On a duplicate this revalidates the stored event; the local store returns its original row
    // and consumes no sequence.
    return this.#events.recordEvent({
      eventId: input.redemptionEventId,
      terminalId: input.terminalId,
      storeId: input.storeId,
      schemaVersion: 1,
      eventType: 'giftcard_redeem',
      occurredAt: input.occurredAt,
      referenceEventId: null,
      customerId: null,
      giftCardId: lease.giftCardId,
      currencyCode: input.currencyCode,
      amountMinor: input.amountMinor.toString(),
      payload: { mode: 'OFFLINE', leaseId: lease.leaseId },
    });
  }
}

function assertLeaseMatches(lease: LocalLease, input: OfflineSpendInput): void {
  if (lease.terminalId !== input.terminalId || lease.giftCardId !== input.cardId) {
    throw new AppError(
      'BUSINESS_RULE_VIOLATION',
      'The lease does not authorize this card on this terminal',
    );
  }

  if (lease.currencyCode !== input.currencyCode) {
    throw new AppError('BUSINESS_RULE_VIOLATION', 'The lease currency does not match the spend', {
      details: {
        field: 'currencyCode',
        leaseCurrencyCode: lease.currencyCode,
      },
    });
  }
}
