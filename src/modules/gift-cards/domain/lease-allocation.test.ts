import { describe, expect, it } from 'vitest';

import { isAppError } from '../../../shared/errors/app-error.js';
import {
  assertLeaseAllocationAllowed,
  maxAggregateExposure,
  type LeaseAllocationCheck,
} from './lease-allocation.js';

function check(overrides: Partial<LeaseAllocationCheck> = {}): LeaseAllocationCheck {
  return {
    cardStatus: 'ACTIVE',
    cardCurrencyCode: 'USD',
    requestCurrencyCode: 'USD',
    balanceMinor: 3000n,
    riskLimitMinor: 2500n,
    outstandingRightsMinor: 0n,
    terminalOutstandingRightsMinor: 0n,
    requestedMinor: 2500n,
    perLeaseCapMinor: 2500n,
    perTerminalCapMinor: 2500n,
    ...overrides,
  };
}

describe('offline lease allocation invariant', () => {
  it('bounds the card by max(balance, 0) + risk limit', () => {
    expect(maxAggregateExposure(3000n, 2500n)).toBe(5500n);
    expect(maxAggregateExposure(0n, 2500n)).toBe(2500n);
    expect(maxAggregateExposure(-500n, 2500n)).toBe(2500n);
  });

  it('permits the two $25 leases in the worked example and refuses the third', () => {
    expect(() => assertLeaseAllocationAllowed(check())).not.toThrow();
    expect(() =>
      assertLeaseAllocationAllowed({
        ...check({ outstandingRightsMinor: 2500n, terminalOutstandingRightsMinor: 0n }),
      }),
    ).not.toThrow();

    try {
      assertLeaseAllocationAllowed({ ...check({ outstandingRightsMinor: 5000n }) });
      expect.unreachable('expected an insufficient-authority error');
    } catch (error) {
      expect(isAppError(error)).toBe(true);
      expect(isAppError(error) ? error.code : undefined).toBe('INSUFFICIENT_OFFLINE_AUTHORITY');
      expect(isAppError(error) ? error.details : undefined).toEqual({ availableMinor: '500' });
    }
  });

  it('refuses a lease above the per-lease cap and above the terminal cap', () => {
    expect(() =>
      assertLeaseAllocationAllowed(check({ requestedMinor: 2600n, perLeaseCapMinor: 2500n })),
    ).toThrowError(/per-lease cap/);

    expect(() =>
      assertLeaseAllocationAllowed({
        ...check({ terminalOutstandingRightsMinor: 2500n, requestedMinor: 2500n }),
      }),
    ).toThrowError(/terminal has insufficient offline authority/);
  });

  it('rejects a non-positive request, a currency mismatch and a non-active card', () => {
    expect(() => assertLeaseAllocationAllowed(check({ requestedMinor: 0n }))).toThrowError(
      /positive integer/,
    );
    expect(() => assertLeaseAllocationAllowed(check({ requestCurrencyCode: 'EUR' }))).toThrowError(
      /denominated in USD/,
    );
    expect(() => assertLeaseAllocationAllowed(check({ cardStatus: 'BLOCKED' }))).toThrowError(
      /cannot issue offline leases/,
    );
  });
});
