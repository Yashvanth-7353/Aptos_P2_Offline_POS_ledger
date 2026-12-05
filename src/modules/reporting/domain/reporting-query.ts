import { AppError } from '../../../shared/errors/app-error.js';

/**
 * Reporting query validation (T022; `STACK.md` §6.4–§6.5).
 *
 * A report is read by finance, so a malformed filter must fail loudly with a stable code and the
 * field that was wrong. Nothing here touches the database: the command is fully validated before a
 * connection is checked out, and the repository only ever sees typed values (a bigint cursor, not a
 * caller-supplied string).
 */

export const ADJUSTMENT_REASONS = ['LATE_EVENT', 'LATE_RETURN', 'LATE_VOID'] as const;
export type AdjustmentReason = (typeof ADJUSTMENT_REASONS)[number];

/** Why a posting landed in a later day, keyed by the source event that caused it. */
export const REASON_BY_EVENT_TYPE: Readonly<Record<string, AdjustmentReason>> = {
  sale: 'LATE_EVENT',
  return: 'LATE_RETURN',
  void: 'LATE_VOID',
};

/** The event type a reason filter selects; the inverse of `REASON_BY_EVENT_TYPE`. */
export const EVENT_TYPE_BY_REASON: Readonly<Record<AdjustmentReason, string>> = {
  LATE_EVENT: 'sale',
  LATE_RETURN: 'return',
  LATE_VOID: 'void',
};

export const DEFAULT_ADJUSTMENT_LIMIT = 50;
export const MAX_ADJUSTMENT_LIMIT = 200;

export interface DailyTotalsQuery {
  readonly storeId: string;
  readonly businessDay: string;
  /** Optional; without it the report returns one entry per currency that has activity. */
  readonly currencyCode?: string;
}

export interface AdjustmentsQuery {
  readonly storeId: string;
  /** The posting day whose adjustments are listed. */
  readonly businessDay: string;
  readonly currencyCode?: string;
  readonly reason?: AdjustmentReason;
  readonly limit: number;
  /** Exclusive keyset position: only postings after this partition sequence are returned. */
  readonly cursor?: bigint;
}

const BUSINESS_DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const UNSIGNED_INTEGER_PATTERN = /^\d+$/;
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

export function parseBusinessDay(value: unknown): string {
  if (typeof value !== 'string') {
    throw invalidFilter('businessDay', 'businessDay must be a calendar date in YYYY-MM-DD form');
  }

  const match = BUSINESS_DAY_PATTERN.exec(value);

  if (match === null) {
    throw invalidFilter('businessDay', 'businessDay must be a calendar date in YYYY-MM-DD form');
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  // PostgreSQL has no year 0 (it would be 1 BC), so accepting it would turn a bad filter into a
  // database error and a 500 instead of a stable 400.
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    throw invalidFilter('businessDay', 'businessDay is not a real calendar date');
  }

  return value;
}

export function parseCurrencyCode(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (typeof value !== 'string' || !CURRENCY_PATTERN.test(value)) {
    throw invalidFilter('currencyCode', 'currencyCode must be a three-letter uppercase code');
  }

  return value;
}

export function parseAdjustmentReason(value: unknown): AdjustmentReason | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (typeof value !== 'string' || !isAdjustmentReason(value)) {
    throw invalidFilter('reason', `reason must be one of ${ADJUSTMENT_REASONS.join(', ')}`);
  }

  return value;
}

export function parseAdjustmentLimit(value: unknown): number {
  if (value === undefined) {
    return DEFAULT_ADJUSTMENT_LIMIT;
  }

  const parsed = typeof value === 'string' ? Number(value) : Number.NaN;

  if (
    !Number.isInteger(parsed) ||
    parsed < 1 ||
    parsed > MAX_ADJUSTMENT_LIMIT ||
    (typeof value === 'string' && !UNSIGNED_INTEGER_PATTERN.test(value))
  ) {
    throw invalidFilter('limit', `limit must be an integer between 1 and ${MAX_ADJUSTMENT_LIMIT}`);
  }

  return parsed;
}

export function parseCursor(value: unknown): bigint | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (typeof value !== 'string' || !UNSIGNED_INTEGER_PATTERN.test(value)) {
    throw invalidFilter('cursor', 'cursor must be a non-negative integer');
  }

  return BigInt(value);
}

export function parseDailyTotalsQuery(storeId: string, query: unknown): DailyTotalsQuery {
  const filters = queryRecord(query);
  const businessDay = parseBusinessDay(filters['businessDay']);
  const currencyCode = parseCurrencyCode(filters['currencyCode']);

  return currencyCode === undefined
    ? { storeId, businessDay }
    : { storeId, businessDay, currencyCode };
}

export function parseAdjustmentsQuery(storeId: string, query: unknown): AdjustmentsQuery {
  const filters = queryRecord(query);
  const businessDay = parseBusinessDay(filters['businessDay']);
  const currencyCode = parseCurrencyCode(filters['currencyCode']);
  const reason = parseAdjustmentReason(filters['reason']);
  const limit = parseAdjustmentLimit(filters['limit']);
  const cursor = parseCursor(filters['cursor']);

  return {
    storeId,
    businessDay,
    limit,
    ...(currencyCode === undefined ? {} : { currencyCode }),
    ...(reason === undefined ? {} : { reason }),
    ...(cursor === undefined ? {} : { cursor }),
  };
}

function queryRecord(query: unknown): Record<string, unknown> {
  return typeof query === 'object' && query !== null ? (query as Record<string, unknown>) : {};
}

function isAdjustmentReason(value: string): value is AdjustmentReason {
  return (ADJUSTMENT_REASONS as readonly string[]).includes(value);
}

function daysInMonth(year: number, month: number): number {
  if (month === 2 && isLeapYear(year)) {
    return 29;
  }

  return DAYS_IN_MONTH[month - 1] ?? 0;
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function invalidFilter(field: string, message: string): AppError {
  return new AppError('VALIDATION_ERROR', message, { details: { field } });
}
