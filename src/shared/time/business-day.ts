import { DateTime } from 'luxon';

import { AppError } from '../errors/app-error.js';

/**
 * Store-local business days.
 *
 * A business day is the half-open local interval `[02:00 on D, 02:00 on D+1)`: exactly 02:00 belongs
 * to the new day. The calculation uses the store's IANA zone rather than a fixed UTC offset, so DST
 * transitions are handled by the timezone database instead of arithmetic.
 */

export const DEFAULT_BUSINESS_DAY_CUTOFF = '02:00';

const CUTOFF_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const BUSINESS_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export interface BusinessDayWindow {
  readonly businessDay: string;
  /** First instant inside the window (inclusive). */
  readonly startsAt: Date;
  /** First instant after the window (exclusive). */
  readonly endsAt: Date;
}

/**
 * The business day that owns `instant` in the store's zone.
 *
 * At 01:59:59 local the previous day still owns the instant; at exactly 02:00 the new day does.
 */
export function businessDayOf(
  instant: Date,
  timeZone: string,
  cutoff: string = DEFAULT_BUSINESS_DAY_CUTOFF,
): string {
  const cutoffSeconds = parseCutoff(cutoff);
  const local = toStoreLocal(instant, timeZone);
  const secondsOfDay = local.hour * 3_600 + local.minute * 60 + local.second;

  const owner = secondsOfDay >= cutoffSeconds ? local : local.minus({ days: 1 });
  const isoDate = owner.toISODate();

  if (isoDate === null) {
    throw new AppError('VALIDATION_ERROR', `Could not resolve a business day in zone ${timeZone}`);
  }

  return isoDate;
}

/**
 * Move a business-day key by whole days.
 *
 * Pure date arithmetic in UTC: a business-day key names a local date, and adding days to a date is
 * not a timezone operation. Using a zoned `DateTime` here would reintroduce the DST gap the window
 * calculation deliberately handles.
 */
export function shiftBusinessDay(businessDay: string, days: number): string {
  if (!BUSINESS_DAY_PATTERN.test(businessDay)) {
    throw new AppError('VALIDATION_ERROR', 'businessDay must be a YYYY-MM-DD date');
  }

  const shifted = DateTime.fromISO(businessDay, { zone: 'utc' }).plus({ days });
  const isoDate = shifted.toISODate();

  if (!shifted.isValid || isoDate === null) {
    throw new AppError('VALIDATION_ERROR', `Could not shift business day ${businessDay}`);
  }

  return isoDate;
}

/** The concrete UTC instants that bound one store-local business day. */
export function businessDayWindow(
  businessDay: string,
  timeZone: string,
  cutoff: string = DEFAULT_BUSINESS_DAY_CUTOFF,
): BusinessDayWindow {
  if (!BUSINESS_DAY_PATTERN.test(businessDay)) {
    throw new AppError('VALIDATION_ERROR', 'businessDay must be a YYYY-MM-DD date');
  }

  const cutoffSeconds = parseCutoff(cutoff);
  const cutoffHour = Math.floor(cutoffSeconds / 3_600);
  const cutoffMinute = Math.floor((cutoffSeconds % 3_600) / 60);

  const boundary = (date: string): DateTime =>
    DateTime.fromISO(date, { zone: timeZone }).set({
      hour: cutoffHour,
      minute: cutoffMinute,
      second: 0,
      millisecond: 0,
    });

  const start = boundary(businessDay);
  const nextDate = DateTime.fromISO(businessDay, { zone: timeZone }).plus({ days: 1 }).toISODate();

  if (!start.isValid || nextDate === null) {
    throw new AppError(
      'VALIDATION_ERROR',
      `Invalid business-day boundary for ${businessDay} in zone ${timeZone}`,
    );
  }

  // Each boundary is rebuilt from a local date at the cutoff time. When the cutoff does not exist
  // because of a spring-forward gap, the zone moves it to the first valid instant after it, so
  // that window is 23 hours long. Using `plus({ days: 1 })` on the already-shifted start would
  // instead end an hour after the next cutoff and leak the following day's first hour.
  const end = boundary(nextDate);

  if (!end.isValid) {
    throw new AppError(
      'VALIDATION_ERROR',
      `Invalid business-day boundary for ${businessDay} in zone ${timeZone}`,
    );
  }

  return {
    businessDay,
    startsAt: start.toUTC().toJSDate(),
    endsAt: end.toUTC().toJSDate(),
  };
}

function toStoreLocal(instant: Date, timeZone: string): DateTime {
  const local = DateTime.fromJSDate(instant, { zone: timeZone });

  if (!local.isValid) {
    throw new AppError('VALIDATION_ERROR', `Invalid instant or IANA time zone: ${timeZone}`);
  }

  return local;
}

function parseCutoff(cutoff: string): number {
  const match = CUTOFF_PATTERN.exec(cutoff);

  if (match === null) {
    throw new AppError('VALIDATION_ERROR', 'Business-day cutoff must be a HH:MM local time');
  }

  const hours = Number(match[1]);
  const minutes = Number(match[2]);

  return hours * 3_600 + minutes * 60;
}
