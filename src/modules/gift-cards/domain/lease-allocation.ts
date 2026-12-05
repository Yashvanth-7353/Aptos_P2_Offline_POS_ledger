import { AppError } from '../../../shared/errors/app-error.js';
import type { GiftCardStatus } from './gift-card-redemption.js';

/**
 * The global offline escrow invariant (T024; ADR-015).
 *
 * `R` is the sum of every ACTIVE/RECONCILING lease authorization for the card. A new lease is only
 * allowed while `R + requested <= max(balance, 0) + riskLimit`. Per-lease and per-terminal caps
 * bound a single terminal, but the global inequality is the guarantee: adding stores never
 * multiplies the worst-case exposure.
 *
 * The card's configured `max_offline_overdraft_minor` is `L` and, as ADR-015 records, also serves
 * as the per-lease and per-terminal cap in the worked example.
 */

export const OFFLINE_LEASE_TTL_SECONDS = 3_600;

export interface LeaseAllocationCheck {
  readonly cardStatus: GiftCardStatus;
  readonly cardCurrencyCode: string;
  readonly requestCurrencyCode: string;
  readonly balanceMinor: bigint;
  /** `L`: the card's configured maximum aggregate overdraft. */
  readonly riskLimitMinor: bigint;
  /** `R`: all unclosed authorizations for this card. */
  readonly outstandingRightsMinor: bigint;
  /** This terminal's unclosed authorizations for this card. */
  readonly terminalOutstandingRightsMinor: bigint;
  readonly requestedMinor: bigint;
  readonly perLeaseCapMinor: bigint;
  readonly perTerminalCapMinor: bigint;
}

/** `max(B, 0) + L`. A negative reconciled balance earns no extra offline budget. */
export function maxAggregateExposure(balanceMinor: bigint, riskLimitMinor: bigint): bigint {
  return (balanceMinor > 0n ? balanceMinor : 0n) + riskLimitMinor;
}

export function assertLeaseAllocationAllowed(check: LeaseAllocationCheck): void {
  if (check.requestedMinor <= 0n) {
    throw new AppError('VALIDATION_ERROR', 'requestedAmountMinor must be a positive integer', {
      details: { field: 'requestedAmountMinor' },
    });
  }

  if (check.cardCurrencyCode !== check.requestCurrencyCode) {
    throw new AppError(
      'BUSINESS_RULE_VIOLATION',
      `The card is denominated in ${check.cardCurrencyCode}, not ${check.requestCurrencyCode}`,
      {
        details: {
          field: 'currencyCode',
          cardCurrencyCode: check.cardCurrencyCode,
          requestCurrencyCode: check.requestCurrencyCode,
        },
      },
    );
  }

  if (check.cardStatus !== 'ACTIVE') {
    throw new AppError(
      'BUSINESS_RULE_VIOLATION',
      `A ${check.cardStatus} gift card cannot issue offline leases`,
      { details: { field: 'status', status: check.cardStatus } },
    );
  }

  if (check.requestedMinor > check.perLeaseCapMinor) {
    throw new AppError('VALIDATION_ERROR', 'The requested lease exceeds the per-lease cap', {
      details: {
        field: 'requestedAmountMinor',
        maxLeaseMinor: check.perLeaseCapMinor.toString(),
        requestedMinor: check.requestedMinor.toString(),
      },
    });
  }

  const terminalAvailable = positiveOrZero(
    check.perTerminalCapMinor - check.terminalOutstandingRightsMinor,
  );

  if (check.requestedMinor > terminalAvailable) {
    throw insufficientAuthority(
      'The terminal has insufficient offline authority',
      terminalAvailable,
    );
  }

  const budget = maxAggregateExposure(check.balanceMinor, check.riskLimitMinor);
  const cardAvailable = positiveOrZero(budget - check.outstandingRightsMinor);

  if (check.requestedMinor > cardAvailable) {
    throw insufficientAuthority('The card has insufficient offline authority', cardAvailable);
  }
}

function positiveOrZero(value: bigint): bigint {
  return value > 0n ? value : 0n;
}

function insufficientAuthority(message: string, availableMinor: bigint): AppError {
  return new AppError('INSUFFICIENT_OFFLINE_AUTHORITY', message, {
    details: { availableMinor: availableMinor.toString() },
  });
}
