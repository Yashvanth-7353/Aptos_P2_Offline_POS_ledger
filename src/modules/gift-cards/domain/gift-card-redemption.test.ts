import { describe, expect, it } from 'vitest';

import { isAppError } from '../../../shared/errors/app-error.js';
import {
  assertOnlineRedemptionAllowed,
  assertPositiveRedemptionAmount,
  onlineSpendableMinor,
} from './gift-card-redemption.js';

describe('gift-card online redemption rules', () => {
  const base = {
    cardStatus: 'ACTIVE' as const,
    cardCurrencyCode: 'USD',
    requestCurrencyCode: 'USD',
    balanceMinor: 3000n,
    activeLeaseAuthorizationsMinor: 0n,
    amountMinor: 2000n,
  };

  it('subtracts unclosed lease escrow and never reports a negative spendable balance', () => {
    expect(onlineSpendableMinor(3000n, 0n)).toBe(3000n);
    expect(onlineSpendableMinor(3000n, 2500n)).toBe(500n);
    expect(onlineSpendableMinor(1000n, 2500n)).toBe(0n);
  });

  it('returns the balance left after a permitted redemption', () => {
    expect(assertOnlineRedemptionAllowed(base)).toBe(1000n);
  });

  it('refuses a non-positive amount before any other check', () => {
    expect(() => assertPositiveRedemptionAmount(0n)).toThrowError(/positive integer/);
    expect(() =>
      assertOnlineRedemptionAllowed({ ...base, amountMinor: 0n, requestCurrencyCode: 'EUR' }),
    ).toThrowError(/positive integer/);
  });

  it('rejects a currency mismatch and a card that cannot spend', () => {
    expect(() =>
      assertOnlineRedemptionAllowed({ ...base, requestCurrencyCode: 'EUR' }),
    ).toThrowError(/denominated in USD/);

    for (const cardStatus of ['BLOCKED', 'CLOSED', 'OVERDRAWN'] as const) {
      expect(() => assertOnlineRedemptionAllowed({ ...base, cardStatus })).toThrowError(
        new RegExp(`A ${cardStatus} gift card`),
      );
    }
  });

  it('rejects a spend that exceeds the unencumbered balance', () => {
    expect(() =>
      assertOnlineRedemptionAllowed({ ...base, balanceMinor: 1000n, amountMinor: 2000n }),
    ).toThrowError(/insufficient spendable balance/);

    try {
      assertOnlineRedemptionAllowed({
        ...base,
        balanceMinor: 3000n,
        activeLeaseAuthorizationsMinor: 2500n,
      });
      expect.unreachable('expected an insufficient-balance error');
    } catch (error) {
      expect(isAppError(error)).toBe(true);
      expect(isAppError(error) ? error.code : undefined).toBe('INSUFFICIENT_BALANCE');
      expect(isAppError(error) ? error.details : undefined).toEqual({
        field: 'amountMinor',
        spendableMinor: '500',
        amountMinor: '2000',
      });
    }
  });
});
