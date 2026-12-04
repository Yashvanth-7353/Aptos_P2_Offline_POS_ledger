import { randomUUID } from 'node:crypto';

import pino, { type DestinationStream, type Logger } from 'pino';

import { SERVICE_NAME } from '../service-info.js';
import type { LogLevel } from './log-levels.js';

/** Replacement text for sensitive values. Constant so log searches can filter on it. */
export const REDACTED = '[REDACTED]';

/**
 * Field paths scrubbed from every log record.
 *
 * Secrets reach logs in three shapes, all covered here: HTTP headers
 * (`req.headers.authorization`, the terminal bearer token), explicit credential
 * fields (`token`, `password`, `secret`), and signed offline lease tokens
 * (`leaseToken`, possibly nested one level deep). One-level wildcards cover
 * domain objects such as `{ lease: { leaseToken } }` without redacting the
 * object itself, which keeps debugging useful.
 */
export const REDACT_PATHS = [
  'authorization',
  'cookie',
  'password',
  'secret',
  'token',
  'leaseToken',
  'terminalToken',
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-terminal-token"]',
  '*.authorization',
  '*.password',
  '*.secret',
  '*.token',
  '*.leaseToken',
  '*.terminalToken',
] as const;

export interface LoggerSettings {
  readonly level: LogLevel;
  /** Deployment label, logged as a base field (for example `production`). */
  readonly environment: string;
}

/**
 * Create the root logger for a process.
 *
 * Output is always newline-delimited JSON: structured logs are a requirement, and a
 * pretty-printer can be piped in during development without changing the payload.
 *
 * @param destination Optional stream, used by tests to capture records instead of stdout.
 */
export function createLogger(settings: LoggerSettings, destination?: DestinationStream): Logger {
  const options: pino.LoggerOptions = {
    level: settings.level,
    base: { service: SERVICE_NAME, env: settings.environment },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: [...REDACT_PATHS], censor: REDACTED },
  };

  return destination === undefined ? pino(options) : pino(options, destination);
}

/** Correlation fields carried by every log line produced while handling one request or batch. */
export interface RequestLogContext {
  readonly requestId: string;
  readonly correlationId?: string;
  readonly terminalId?: string;
  readonly storeId?: string;
  readonly batchId?: string;
}

const OPTIONAL_CONTEXT_KEYS = ['correlationId', 'terminalId', 'storeId', 'batchId'] as const;

/**
 * Bind request-scoped identifiers onto a child logger.
 *
 * `requestId` is server-assigned; `correlationId` is whatever the caller sent, so a
 * terminal retry can be followed across batches. Absent optional fields are omitted
 * rather than logged as `undefined`.
 */
export function createRequestLogger(parent: Logger, context: RequestLogContext): Logger {
  const bindings: Record<string, string> = { requestId: context.requestId };

  for (const key of OPTIONAL_CONTEXT_KEYS) {
    const value = context[key];
    if (value !== undefined) {
      bindings[key] = value;
    }
  }

  return parent.child(bindings);
}

/** Generate a server-assigned request identifier. */
export function newRequestId(): string {
  return randomUUID();
}
