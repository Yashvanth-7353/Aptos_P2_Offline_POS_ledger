import { describe, expect, it } from 'vitest';

import { isAppError } from '../../../shared/errors/app-error.js';
import {
  parseLeaseClaim,
  signLeaseClaim,
  verifyLeaseToken,
  type LeaseClaim,
} from './lease-claim.js';

const SECRET = 'x'.repeat(32);
const ISSUED_AT = '2026-12-05T10:00:00.000Z';
const EXPIRES_AT = '2026-12-05T11:00:00.000Z';

function claim(overrides: Partial<LeaseClaim> = {}): LeaseClaim {
  return {
    version: 1,
    leaseId: '018f0000-0000-7000-8000-000000000601',
    cardId: 'CARD-1',
    storeId: 'STORE-1',
    terminalId: 'TERMINAL-1',
    currencyCode: 'USD',
    authorizedMinor: '2500',
    issuedAt: ISSUED_AT,
    expiresAt: EXPIRES_AT,
    fencingEpoch: '3',
    ...overrides,
  };
}

const now = new Date('2026-12-05T10:30:00.000Z');

describe('signed lease claims', () => {
  it('round-trips every bound field', () => {
    const token = signLeaseClaim(claim(), SECRET);

    expect(verifyLeaseToken(token, SECRET, now)).toEqual(claim());
  });

  it('rejects a modified payload or signature and a different secret', () => {
    const token = signLeaseClaim(claim(), SECRET);
    const [payload, signature] = token.split('.') as [string, string];
    const modifiedPayload = `${payload.slice(0, -1)}${payload.endsWith('A') ? 'B' : 'A'}`;

    expect(() => verifyLeaseToken(`${modifiedPayload}.${signature}`, SECRET, now)).toThrowError(
      /signature does not match/,
    );
    expect(() => verifyLeaseToken(`${payload}.${signature}x`, SECRET, now)).toThrowError(
      /signature does not match/,
    );
    expect(() => verifyLeaseToken(token, 'y'.repeat(32), now)).toThrowError(
      /signature does not match/,
    );
  });

  it('rejects an expired lease against the supplied clock', () => {
    const token = signLeaseClaim(claim(), SECRET);

    expect(() =>
      verifyLeaseToken(token, SECRET, new Date('2026-12-05T11:00:00.000Z')),
    ).toThrowError(/expired/);
  });

  it('rejects malformed tokens before parsing their content', () => {
    for (const token of ['', 'no-dot', 'a.b.c']) {
      expect(() => verifyLeaseToken(token, SECRET, now)).toThrowError(/malformed/);
    }
  });

  it('refuses a claim with an unsupported version, bad fields or bad timestamps', () => {
    expect(() => parseLeaseClaim({ ...claim(), version: 2 })).toThrowError(/version/);
    expect(() => parseLeaseClaim({ ...claim(), currencyCode: 'usd' })).toThrowError(/currency/);
    expect(() => parseLeaseClaim({ ...claim(), authorizedMinor: '0' })).toThrowError(/positive/);
    expect(() => parseLeaseClaim({ ...claim(), fencingEpoch: '-1' })).toThrowError(
      /unsigned integer/,
    );
    expect(() =>
      parseLeaseClaim({ ...claim(), expiresAt: '2026-12-05T09:00:00.000Z' }),
    ).toThrowError(/timestamps/);
  });

  it('reports every verification failure as a stable lease-claim error', () => {
    try {
      verifyLeaseToken('nope', SECRET, now);
      expect.unreachable('expected an invalid-claim error');
    } catch (error) {
      expect(isAppError(error)).toBe(true);
      expect(isAppError(error) ? error.code : undefined).toBe('LEASE_CLAIM_INVALID');
    }
  });
});
