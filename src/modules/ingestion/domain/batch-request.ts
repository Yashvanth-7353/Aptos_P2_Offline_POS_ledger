import { z } from 'zod';

import { AppError } from '../../../shared/errors/app-error.js';
import { posEventSchema, type PosEvent } from '../../../shared/events/pos-event.js';

/**
 * Validation of an untrusted ingestion request (`STACK.md` §6.1).
 *
 * Everything the caller controls is checked here before a database session is opened: the batch
 * envelope, the per-event schemas, uniqueness of event IDs and terminal sequences inside the
 * batch, and the configured event-count bound. The store is deliberately absent from the request;
 * it is derived from the authenticated terminal and added when the canonical payload is formed.
 */

const INSTANT = z
  .string()
  .refine(isIsoInstant, 'must be an ISO-8601 instant with an explicit offset');

const batchEnvelopeSchema = z.object({
  batchId: z.uuid(),
  terminalId: z.string().min(1).max(128),
  clientCreatedAt: INSTANT.nullable().optional(),
  events: z.array(z.unknown()).min(1),
});

export interface BatchLimits {
  readonly maxEvents: number;
}

export interface ParsedBatch {
  readonly batchId: string;
  readonly terminalId: string;
  /** The terminal's clock at batch creation, or `null` when it did not send one. */
  readonly clientCreatedAt: string | null;
  readonly events: readonly PosEvent[];
}

export interface CanonicalBatchPayload {
  readonly batchId: string;
  readonly terminalId: string;
  readonly storeId: string;
  readonly events: readonly PosEvent[];
}

/**
 * Validate a request body and return typed events.
 *
 * @throws AppError `VALIDATION_ERROR` with every issue path, so a terminal can fix its payload
 *         without the API echoing any part of the value.
 */
export function parseBatchRequest(input: unknown, limits: BatchLimits): ParsedBatch {
  const envelope = batchEnvelopeSchema.safeParse(input);

  if (!envelope.success) {
    throw new AppError('VALIDATION_ERROR', 'Invalid batch request', {
      details: envelope.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
  }

  const { batchId, terminalId, clientCreatedAt, events } = envelope.data;

  if (events.length > limits.maxEvents) {
    throw new AppError(
      'VALIDATION_ERROR',
      `A batch may contain at most ${limits.maxEvents} events`,
      { details: { maxEvents: limits.maxEvents, received: events.length } },
    );
  }

  const parsedEvents: PosEvent[] = [];
  const issues: { path: string; message: string }[] = [];

  for (const [index, event] of events.entries()) {
    const result = posEventSchema.safeParse(event);

    if (!result.success) {
      for (const issue of result.error.issues) {
        issues.push({
          path: ['events', index, ...issue.path].join('.'),
          message: issue.message,
        });
      }
      continue;
    }

    parsedEvents.push(result.data);
  }

  if (issues.length > 0) {
    throw new AppError('VALIDATION_ERROR', 'Invalid POS event in the batch', { details: issues });
  }

  assertUnique(
    parsedEvents.map((event) => event.eventId),
    'eventId',
    'eventId must be unique within a batch',
  );
  assertUnique(
    parsedEvents.map((event) => event.terminalSequence),
    'terminalSequence',
    'terminalSequence must be unique within a batch',
  );

  return {
    batchId,
    terminalId,
    clientCreatedAt: clientCreatedAt ?? null,
    events: parsedEvents,
  };
}

/** The canonical payload whose SHA-256 is the batch identity; the store comes from the terminal. */
export function canonicalBatchPayload(batch: ParsedBatch, storeId: string): CanonicalBatchPayload {
  return {
    batchId: batch.batchId,
    terminalId: batch.terminalId,
    storeId,
    events: batch.events,
  };
}

function assertUnique(values: readonly string[], field: string, message: string): void {
  const seen = new Set<string>();

  for (const value of values) {
    if (seen.has(value)) {
      throw new AppError('VALIDATION_ERROR', message, { details: { field, value } });
    }
    seen.add(value);
  }
}

function isIsoInstant(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    return false;
  }

  return !Number.isNaN(Date.parse(value));
}
