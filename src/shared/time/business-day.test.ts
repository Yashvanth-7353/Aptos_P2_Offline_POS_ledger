import { describe, expect, it } from 'vitest';

import { AppError } from '../errors/app-error.js';
import { businessDayOf, businessDayWindow } from './business-day.js';

const NEW_YORK = 'America/New_York';
const KOLKATA = 'Asia/Kolkata';

function at(iso: string): Date {
  return new Date(iso);
}

describe('businessDayOf', () => {
  it('keeps 01:59:59 local in the previous business day', () => {
    // 06:59:59Z is 01:59:59 EST on 2026-12-04.
    expect(businessDayOf(at('2026-12-04T06:59:59Z'), NEW_YORK)).toBe('2026-12-03');
  });

  it('starts the new business day at exactly 02:00 local', () => {
    expect(businessDayOf(at('2026-12-04T07:00:00Z'), NEW_YORK)).toBe('2026-12-04');
  });

  it('keeps 02:00:01 local in the new business day', () => {
    expect(businessDayOf(at('2026-12-04T07:00:01Z'), NEW_YORK)).toBe('2026-12-04');
  });

  it('uses the store zone rather than UTC', () => {
    // 20:29:59Z is 01:59:59 IST on 2026-12-05, so the business day is still 2026-12-04.
    expect(businessDayOf(at('2026-12-04T20:29:59Z'), KOLKATA)).toBe('2026-12-04');
    expect(businessDayOf(at('2026-12-04T20:30:00Z'), KOLKATA)).toBe('2026-12-05');
  });

  it('handles the spring-forward DST jump without losing a day', () => {
    // New York jumps 02:00 -> 03:00 on 2026-03-08.
    expect(businessDayOf(at('2026-03-08T06:30:00Z'), NEW_YORK)).toBe('2026-03-07');
    expect(businessDayOf(at('2026-03-08T07:30:00Z'), NEW_YORK)).toBe('2026-03-08');
  });

  it('handles the fall-back DST change', () => {
    // New York repeats 01:00-02:00 on 2026-11-01; both instants belong to the previous day.
    expect(businessDayOf(at('2026-11-01T05:30:00Z'), NEW_YORK)).toBe('2026-10-31');
    expect(businessDayOf(at('2026-11-01T06:30:00Z'), NEW_YORK)).toBe('2026-10-31');
    expect(businessDayOf(at('2026-11-01T07:00:00Z'), NEW_YORK)).toBe('2026-11-01');
  });

  it('rejects an unknown time zone and a malformed cutoff', () => {
    expect(() => businessDayOf(at('2026-12-04T12:00:00Z'), 'Mars/Olympus')).toThrow(AppError);
    expect(() => businessDayOf(at('2026-12-04T12:00:00Z'), NEW_YORK, '2:00')).toThrow(AppError);
    expect(() => businessDayOf(at('2026-12-04T12:00:00Z'), NEW_YORK, '24:00')).toThrow(AppError);
  });
});

describe('businessDayWindow', () => {
  it('returns a half-open window whose start belongs to the day and whose end does not', () => {
    const window = businessDayWindow('2026-12-04', NEW_YORK);

    expect(window.startsAt.toISOString()).toBe('2026-12-04T07:00:00.000Z');
    expect(window.endsAt.toISOString()).toBe('2026-12-05T07:00:00.000Z');
    expect(businessDayOf(window.startsAt, NEW_YORK)).toBe('2026-12-04');
    expect(businessDayOf(new Date(window.endsAt.getTime() - 1), NEW_YORK)).toBe('2026-12-04');
    expect(businessDayOf(window.endsAt, NEW_YORK)).toBe('2026-12-05');
  });

  it('respects a non-UTC store zone', () => {
    const window = businessDayWindow('2026-12-04', KOLKATA);

    // 02:00 IST is 20:30Z on the previous UTC date.
    expect(window.startsAt.toISOString()).toBe('2026-12-03T20:30:00.000Z');
    expect(window.endsAt.toISOString()).toBe('2026-12-04T20:30:00.000Z');
  });

  it('stays half-open across both DST transitions', () => {
    for (const day of ['2026-03-08', '2026-11-01']) {
      const window = businessDayWindow(day, NEW_YORK);
      const hours = (window.endsAt.getTime() - window.startsAt.getTime()) / 3_600_000;

      // A DST day is 23 or 25 hours; the boundary rule must not be replaced by a fixed 24 hours.
      expect(hours).toBeGreaterThanOrEqual(23);
      expect(hours).toBeLessThanOrEqual(25);
      expect(businessDayOf(window.startsAt, NEW_YORK)).toBe(day);
      expect(businessDayOf(new Date(window.endsAt.getTime() - 1), NEW_YORK)).toBe(day);
    }
  });

  it('rejects a malformed date', () => {
    for (const day of ['2026-13-01', '2026-1-1', '04/12/2026', '']) {
      expect(() => businessDayWindow(day, NEW_YORK)).toThrow(AppError);
    }
  });
});
