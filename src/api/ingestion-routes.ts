import type { ApiApp } from './app.js';
import {
  canonicalBatchPayload,
  parseBatchRequest,
} from '../modules/ingestion/domain/batch-request.js';
import type { BatchLimits, ParsedBatch } from '../modules/ingestion/domain/batch-request.js';
import type { IngestionRepository } from '../modules/ingestion/application/ingestion-repository.js';
import { AppError } from '../shared/errors/app-error.js';
import { canonicalJson, hashCanonical } from '../shared/hashing/canonical-json.js';
import { authenticatedTerminal, requireTerminal } from './terminal-auth.js';
import type { TerminalAuthenticator } from './terminal-authenticator.js';

/**
 * Ingestion routes (`STACK.md` §6.1–§6.3).
 *
 * The body is validated before a connection is touched; the store is always the authenticated
 * terminal's store; and read routes are scoped to that store so one terminal cannot inspect
 * another store's batches or events.
 */

export interface IngestionRouteOptions extends BatchLimits {
  readonly repository: IngestionRepository;
  readonly authenticator: TerminalAuthenticator;
  readonly maxBytes: number;
}

export function registerIngestionRoutes(app: ApiApp, options: IngestionRouteOptions): void {
  const authenticate = requireTerminal(options.authenticator);

  app.post('/api/v1/pos/events/batch', { preHandler: authenticate }, async (request, reply) => {
    const terminal = authenticatedTerminal(request);
    const batch = parseBatchRequest(request.body, { maxEvents: options.maxEvents });

    if (batch.terminalId !== terminal.terminalId) {
      throw new AppError('VALIDATION_ERROR', 'terminalId must match the authenticated terminal', {
        details: { field: 'terminalId' },
      });
    }

    assertWithinByteLimit(batch, terminal.storeId, options.maxBytes);

    const payload = canonicalBatchPayload(batch, terminal.storeId);
    const receipt = await options.repository.acceptBatch({
      batchId: payload.batchId,
      terminalId: terminal.terminalId,
      storeId: terminal.storeId,
      clientCreatedAt: batch.clientCreatedAt,
      payloadSha256: hashCanonical(payload),
      events: batch.events,
    });

    return reply.code(receipt.created ? 202 : 200).send({
      batchId: receipt.batchId,
      status: receipt.status,
      receivedAt: receipt.receivedAt,
      acceptedCount: receipt.acceptedCount,
      duplicateCount: receipt.duplicateCount,
      processingStatusUrl: `/api/v1/pos/batches/${receipt.batchId}`,
    });
  });

  app.get<{ Params: { batchId: string } }>(
    '/api/v1/pos/batches/:batchId',
    { preHandler: authenticate },
    async (request) => {
      const terminal = authenticatedTerminal(request);
      const batch = await options.repository.getBatch(request.params.batchId, terminal.storeId);

      if (batch === undefined) {
        throw new AppError('BATCH_NOT_FOUND', 'The batch does not exist in this store');
      }

      return batch;
    },
  );

  app.get<{ Params: { eventId: string } }>(
    '/api/v1/pos/events/:eventId',
    { preHandler: authenticate },
    async (request) => {
      const terminal = authenticatedTerminal(request);
      const event = await options.repository.getEvent(request.params.eventId, terminal.storeId);

      if (event === undefined) {
        throw new AppError('EVENT_NOT_FOUND', 'The event does not exist in this store');
      }

      return event;
    },
  );
}

/**
 * The configured body bound applies to the canonical payload, so it is checked here even though
 * Fastify already refused a larger raw body.
 */
function assertWithinByteLimit(batch: ParsedBatch, storeId: string, maxBytes: number): void {
  const payload = canonicalBatchPayload(batch, storeId);
  const bytes = Buffer.byteLength(canonicalJson(payload), 'utf8');

  if (bytes > maxBytes) {
    throw new AppError('VALIDATION_ERROR', 'Batch payload exceeds the configured byte limit', {
      details: { maxBytes, bytes },
    });
  }
}
