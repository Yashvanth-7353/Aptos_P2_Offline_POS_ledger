/**
 * Typed application and domain errors.
 *
 * The stable codes come from `STACK.md` §8. An error carries a code and a message that is safe to
 * show to a caller; HTTP status mapping lives in the API adapter (`src/api/error-response.ts`), so
 * domain code never depends on HTTP.
 */

export const APP_ERROR_CODES = [
  'VALIDATION_ERROR',
  'UNAUTHENTICATED_TERMINAL',
  'TERMINAL_NOT_AUTHORIZED_FOR_STORE',
  'BATCH_NOT_FOUND',
  'EVENT_NOT_FOUND',
  'STORE_NOT_FOUND',
  'BUSINESS_DAY_NOT_FOUND',
  'GIFT_CARD_NOT_FOUND',
  'BATCH_ID_CONFLICT',
  'EVENT_ID_PAYLOAD_CONFLICT',
  'INSUFFICIENT_BALANCE',
  'INSUFFICIENT_OFFLINE_AUTHORITY',
  'LEASE_ALREADY_CLOSED',
  'LEASE_CLAIM_INVALID',
  'DEPENDENCY_PENDING',
  'BUSINESS_RULE_VIOLATION',
  'EVENT_QUARANTINED',
  'RATE_LIMITED',
  'INTERNAL_ERROR',
  'DATABASE_UNAVAILABLE',
] as const;

export type AppErrorCode = (typeof APP_ERROR_CODES)[number];

export interface AppErrorOptions {
  /** Structured, non-secret context (for example validation issue paths). */
  readonly details?: unknown;
  readonly cause?: unknown;
}

export class AppError extends Error {
  readonly code: AppErrorCode;
  readonly details: unknown;

  constructor(code: AppErrorCode, message: string, options?: AppErrorOptions) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AppError';
    this.code = code;
    this.details = options?.details;
  }
}

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}
