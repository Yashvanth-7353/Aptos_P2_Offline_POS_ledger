import { isAppError, type AppErrorCode } from '../shared/errors/app-error.js';

/**
 * Map typed application errors to stable HTTP responses (`STACK.md` §8).
 *
 * This is the only place that knows HTTP status codes: domain and application code throws
 * `AppError` and knows nothing about the transport. An unexpected error never leaks its message,
 * SQL text, or stack trace to the caller — those belong in the server log, not the response.
 */

export const HTTP_STATUS_BY_ERROR_CODE: Readonly<Record<AppErrorCode, number>> = {
  VALIDATION_ERROR: 400,
  UNAUTHENTICATED_TERMINAL: 401,
  TERMINAL_NOT_AUTHORIZED_FOR_STORE: 403,
  BATCH_NOT_FOUND: 404,
  EVENT_NOT_FOUND: 404,
  STORE_NOT_FOUND: 404,
  BUSINESS_DAY_NOT_FOUND: 404,
  GIFT_CARD_NOT_FOUND: 404,
  BATCH_ID_CONFLICT: 409,
  EVENT_ID_PAYLOAD_CONFLICT: 409,
  INSUFFICIENT_BALANCE: 409,
  INSUFFICIENT_OFFLINE_AUTHORITY: 409,
  LEASE_ALREADY_CLOSED: 409,
  LEASE_CLAIM_INVALID: 422,
  // Not strictly an HTTP error: it is normally a processing state. 409 is used when a caller asks
  // for an effect that is still waiting on its prerequisite.
  DEPENDENCY_PENDING: 409,
  BUSINESS_RULE_VIOLATION: 422,
  EVENT_QUARANTINED: 422,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
  DATABASE_UNAVAILABLE: 503,
};

/** Codes whose internal message must never be echoed to a caller. */
const GENERIC_MESSAGES: Readonly<Partial<Record<AppErrorCode, string>>> = {
  INTERNAL_ERROR: 'An unexpected error occurred',
  DATABASE_UNAVAILABLE: 'The service is temporarily unavailable',
};

export interface PublicErrorBody {
  code: AppErrorCode;
  message: string;
  details?: unknown;
  correlationId?: string;
}

export interface PublicErrorResponse {
  readonly statusCode: number;
  readonly body: PublicErrorBody;
}

export function toErrorResponse(error: unknown, correlationId?: string): PublicErrorResponse {
  const appError = isAppError(error) ? error : undefined;
  const code: AppErrorCode = appError?.code ?? 'INTERNAL_ERROR';
  const message =
    GENERIC_MESSAGES[code] ?? appError?.message ?? GENERIC_MESSAGES.INTERNAL_ERROR ?? 'Error';

  const body: PublicErrorBody = { code, message };

  if (appError?.details !== undefined) {
    body.details = appError.details;
  }

  if (correlationId !== undefined) {
    body.correlationId = correlationId;
  }

  return { statusCode: HTTP_STATUS_BY_ERROR_CODE[code], body };
}
