import { AppError } from '../../../shared/errors/app-error.js';

/**
 * Currency-safe online gift-card spending (T023; `STACK.md` §6.7, ADR-015).
 *
 * A card's spendable balance is not its stored balance: unclosed lease authorizations are escrow
 * for offline terminals, so online redemption may only spend
 * `max(0, balance − active lease authorizations)`. This is pure arithmetic on values the caller
 * read under a card lock; the database transaction is what makes the check and the debit atomic.
 */

export const GIFT_CARD_STATUSES = ['ACTIVE', 'BLOCKED', 'CLOSED', 'OVERDRAWN'] as const;
export type GiftCardStatus = (typeof GIFT_CARD_STATUSES)[number];

export interface OnlineRedemptionCheck {
  readonly cardStatus: GiftCardStatus;
  readonly cardCurrencyCode: string;
  readonly requestCurrencyCode: string;
  readonly balanceMinor: bigint;
  /** Sum of ACTIVE/RECONCILING lease authorizations not yet safely closed. */
  readonly activeLeaseAuthorizationsMinor: bigint;
  readonly amountMinor: bigint;
}

export function assertPositiveRedemptionAmount(amountMinor: bigint): void {
  if (amountMinor <= 0n) {
    throw new AppError('VALIDATION_ERROR', 'amountMinor must be a positive integer', {
      details: { field: 'amountMinor' },
    });
  }
}

/** `max(0, B − R)` from ADR-015. Never negative: an over-encumbered card can spend nothing. */
export function onlineSpendableMinor(
  balanceMinor: bigint,
  activeLeaseAuthorizationsMinor: bigint,
): bigint {
  const available = balanceMinor - activeLeaseAuthorizationsMinor;

  return available > 0n ? available : 0n;
}

/**
 * Validate one online redemption and return the balance it would leave behind.
 *
 * Checks run in a fixed order so the caller always gets the most specific stable error: a
 * non-positive amount, a currency mismatch, a card that cannot spend, then insufficient funds.
 */
export function assertOnlineRedemptionAllowed(check: OnlineRedemptionCheck): bigint {
  assertPositiveRedemptionAmount(check.amountMinor);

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
      `A ${check.cardStatus} gift card cannot be redeemed online`,
      { details: { field: 'status', status: check.cardStatus } },
    );
  }

  const spendableMinor = onlineSpendableMinor(
    check.balanceMinor,
    check.activeLeaseAuthorizationsMinor,
  );

  if (check.amountMinor > spendableMinor) {
    throw new AppError('INSUFFICIENT_BALANCE', 'The gift card has insufficient spendable balance', {
      details: {
        field: 'amountMinor',
        spendableMinor: spendableMinor.toString(),
        amountMinor: check.amountMinor.toString(),
      },
    });
  }

  return check.balanceMinor - check.amountMinor;
}
