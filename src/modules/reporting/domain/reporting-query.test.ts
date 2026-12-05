import { describe, expect, it } from 'vitest';

import { isAppError } from '../../../shared/errors/app-error.js';
import {
  DEFAULT_ADJUSTMENT_LIMIT,
  parseAdjustmentsQuery,
  parseBusinessDay,
  parseCursor,
  parseDailyTotalsQuery,
} from './reporting-query.js';

describe('reporting query validation', () => {
  it('accepts a real calendar date and rejects impossible or malformed ones', () => {
    expect(parseBusinessDay('2026-12-04')).toBe('2026-12-04');
    expect(parseBusinessDay('2024-02-29')).toBe('2024-02-29');

    for (const value of [
      '2026-02-30',
      '2026-13-01',
      '2026-00-10',
      '2026-12-4',
      '04-12-2026',
      '',
      // Year 0 does not exist in PostgreSQL; it must be a validation error, not a 500.
      '0000-01-01',
    ]) {
      expect(() => parseBusinessDay(value)).toThrowError(/businessDay/);
    }

    expect(() => parseBusinessDay(undefined)).toThrowError(/businessDay must be a calendar date/);
  });

  it('reports the invalid field in the error details', () => {
    try {
      parseBusinessDay('2026-12-32');
      expect.unreachable('expected a validation error');
    } catch (error) {
      expect(isAppError(error)).toBe(true);
      expect(isAppError(error) ? error.code : undefined).toBe('VALIDATION_ERROR');
      expect(isAppError(error) ? error.details : undefined).toEqual({ field: 'businessDay' });
    }
  });

  it('validates an optional uppercase currency filter', () => {
    expect(parseDailyTotalsQuery('STORE-1', { businessDay: '2026-12-04' })).toEqual({
      storeId: 'STORE-1',
      businessDay: '2026-12-04',
    });
    expect(
      parseDailyTotalsQuery('STORE-1', { businessDay: '2026-12-04', currencyCode: 'USD' }),
    ).toEqual({ storeId: 'STORE-1', businessDay: '2026-12-04', currencyCode: 'USD' });

    expect(() =>
      parseDailyTotalsQuery('STORE-1', { businessDay: '2026-12-04', currencyCode: 'usd' }),
    ).toThrowError(/currencyCode/);
  });

  it('defaults the adjustment page size and validates reason, limit and cursor', () => {
    expect(parseAdjustmentsQuery('STORE-1', { businessDay: '2026-12-04' })).toEqual({
      storeId: 'STORE-1',
      businessDay: '2026-12-04',
      limit: DEFAULT_ADJUSTMENT_LIMIT,
    });

    expect(
      parseAdjustmentsQuery('STORE-1', {
        businessDay: '2026-12-04',
        reason: 'LATE_RETURN',
        limit: '25',
        cursor: '42',
      }),
    ).toEqual({
      storeId: 'STORE-1',
      businessDay: '2026-12-04',
      limit: 25,
      reason: 'LATE_RETURN',
      cursor: 42n,
    });

    expect(() =>
      parseAdjustmentsQuery('STORE-1', { businessDay: '2026-12-04', reason: 'LATE_GIFT_CARD' }),
    ).toThrowError(/reason must be one of/);
    expect(() =>
      parseAdjustmentsQuery('STORE-1', { businessDay: '2026-12-04', limit: '0' }),
    ).toThrowError(/limit/);
    expect(() =>
      parseAdjustmentsQuery('STORE-1', { businessDay: '2026-12-04', limit: '201' }),
    ).toThrowError(/limit/);
    expect(() =>
      parseAdjustmentsQuery('STORE-1', { businessDay: '2026-12-04', limit: '1.5' }),
    ).toThrowError(/limit/);
    expect(() =>
      parseAdjustmentsQuery('STORE-1', { businessDay: '2026-12-04', cursor: '-1' }),
    ).toThrowError(/cursor/);
    expect(parseCursor('0')).toBe(0n);
  });

  it('treats a missing query object as a missing business day', () => {
    expect(() => parseDailyTotalsQuery('STORE-1', undefined)).toThrowError(/businessDay/);
  });
});
