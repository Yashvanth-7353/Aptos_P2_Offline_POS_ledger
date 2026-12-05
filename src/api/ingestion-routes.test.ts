import { describe, expect, it } from 'vitest';

import { AppError } from '../shared/errors/app-error.js';
import { hashCanonical } from '../shared/hashing/canonical-json.js';
import { createLogger } from '../shared/logging/logger.js';
import { buildApp } from './app.js';
import type {
  AcceptBatchCommand,
  BatchReceipt,
  BatchStatusView,
  EventInspectionView,
  IngestionRepository,
} from '../modules/ingestion/application/ingestion-repository.js';
import type { AuthenticatedTerminal } from './terminal-authenticator.js';

/**
 * HTTP contract tests for ingestion (`STACK.md` §6.1–§6.3).
 *
 * The repository is faked so these tests pin request derivation, status codes and scoping; real
 * database behaviour is covered by the repository integration suite.
 */

const TERMINAL: AuthenticatedTerminal = { terminalId: 'TERMINAL-A', storeId: 'STORE-1' };
const BATCH_ID = '018f0000-0000-7000-8000-000000000001';
const EVENT_ID = '018f0000-0000-7000-8000-000000000101';

class FakeRepository implements IngestionRepository {
  readonly commands: AcceptBatchCommand[] = [];
  readonly batchLookups: { batchId: string; storeId: string }[] = [];
  receipt: BatchReceipt = {
    created: true,
    batchId: BATCH_ID,
    status: 'ACCEPTED',
    receivedAt: '2026-12-04T15:00:01.000Z',
    acceptedCount: 1,
    duplicateCount: 0,
  };
  batch: BatchStatusView | undefined;
  event: EventInspectionView | undefined;
  failure: Error | undefined;

  acceptBatch(command: AcceptBatchCommand): Promise<BatchReceipt> {
    this.commands.push(command);

    return this.failure === undefined
      ? Promise.resolve(this.receipt)
      : Promise.reject(this.failure);
  }

  getBatch(batchId: string, storeId: string): Promise<BatchStatusView | undefined> {
    this.batchLookups.push({ batchId, storeId });
    return Promise.resolve(this.batch);
  }

  getEvent(): Promise<EventInspectionView | undefined> {
    return Promise.resolve(this.event);
  }
}

function saleEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    eventId: EVENT_ID,
    terminalSequence: '1',
    schemaVersion: 1,
    eventType: 'sale',
    occurredAt: '2026-12-04T14:58:00Z',
    currencyCode: 'USD',
    amountMinor: '1250',
    referenceEventId: null,
    customerId: null,
    giftCardId: null,
    payload: {
      saleReference: 'SALE-5001',
      lines: [{ saleLineId: 'L1', sku: 'ITEM-1', quantity: '1', amountMinor: '1250' }],
    },
    ...overrides,
  };
}

function batchBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    batchId: BATCH_ID,
    terminalId: TERMINAL.terminalId,
    clientCreatedAt: '2026-12-04T15:00:00Z',
    events: [saleEvent()],
    ...overrides,
  };
}

function appWith(repository: IngestionRepository, batchMaxBytes = 4_096) {
  return buildApp({
    logger: createLogger({ level: 'silent', environment: 'test' }),
    authenticator: { authenticate: () => Promise.resolve(TERMINAL) },
    database: { checkHealth: () => Promise.resolve({ ok: true, latencyMs: 1 }) },
    ingestion: { repository, batchMaxEvents: 10, batchMaxBytes },
    reporting: {
      getDailyTotals: () => Promise.reject(new Error('reporting is not used in this suite')),
      listAdjustments: () => Promise.reject(new Error('reporting is not used in this suite')),
    },
  });
}

function authorization(): Record<string, string> {
  return { authorization: 'Bearer terminal-token' };
}

describe('ingestion routes', () => {
  it('accepts a new batch with 202 and derives the store from the terminal', async () => {
    const repository = new FakeRepository();
    const app = appWith(repository);

    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/pos/events/batch',
      headers: authorization(),
      payload: batchBody(),
    });

    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({
      batchId: BATCH_ID,
      status: 'ACCEPTED',
      receivedAt: '2026-12-04T15:00:01.000Z',
      acceptedCount: 1,
      duplicateCount: 0,
      processingStatusUrl: `/api/v1/pos/batches/${BATCH_ID}`,
    });

    const command = repository.commands[0];
    expect(command?.terminalId).toBe(TERMINAL.terminalId);
    expect(command?.storeId).toBe(TERMINAL.storeId);
    expect(command?.payloadSha256).toBe(
      hashCanonical({
        batchId: BATCH_ID,
        terminalId: TERMINAL.terminalId,
        storeId: TERMINAL.storeId,
        events: [saleEvent()],
      }),
    );
    await app.close();
  });

  it('answers an identical retry with 200 and reports duplicates', async () => {
    const repository = new FakeRepository();
    repository.receipt = {
      created: false,
      batchId: BATCH_ID,
      status: 'ACCEPTED',
      receivedAt: '2026-12-04T15:00:01.000Z',
      acceptedCount: 0,
      duplicateCount: 1,
    };
    const app = appWith(repository);

    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/pos/events/batch',
      headers: authorization(),
      payload: batchBody(),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ acceptedCount: 0, duplicateCount: 1 });
    await app.close();
  });

  it('returns the stable conflict code when the batch identity is reused', async () => {
    const repository = new FakeRepository();
    repository.failure = new AppError('BATCH_ID_CONFLICT', 'batchId is already used');
    const app = appWith(repository);

    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/pos/events/batch',
      headers: authorization(),
      payload: batchBody(),
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'BATCH_ID_CONFLICT' });
    await app.close();
  });

  it('returns the event conflict code when an event payload changed', async () => {
    const repository = new FakeRepository();
    repository.failure = new AppError('EVENT_ID_PAYLOAD_CONFLICT', 'eventId is already used');
    const app = appWith(repository);

    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/pos/events/batch',
      headers: authorization(),
      payload: batchBody(),
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'EVENT_ID_PAYLOAD_CONFLICT' });
    await app.close();
  });

  it('requires a bearer credential before reading the body', async () => {
    const repository = new FakeRepository();
    const app = appWith(repository);

    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/pos/events/batch',
      payload: batchBody(),
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'UNAUTHENTICATED_TERMINAL' });
    expect(repository.commands).toHaveLength(0);
    await app.close();
  });

  it('rejects a terminalId that is not the authenticated terminal', async () => {
    const repository = new FakeRepository();
    const app = appWith(repository);

    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/pos/events/batch',
      headers: authorization(),
      payload: batchBody({ terminalId: 'TERMINAL-B' }),
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(repository.commands).toHaveLength(0);
    await app.close();
  });

  it('rejects duplicate event identities in one batch without touching the repository', async () => {
    const repository = new FakeRepository();
    const app = appWith(repository);
    const duplicate = saleEvent({ terminalSequence: '2' });

    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/pos/events/batch',
      headers: authorization(),
      payload: batchBody({ events: [saleEvent(), duplicate] }),
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(repository.commands).toHaveLength(0);
    await app.close();
  });

  it('refuses a body larger than the configured limit', async () => {
    const repository = new FakeRepository();
    const app = appWith(repository, 512);

    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/pos/events/batch',
      headers: authorization(),
      payload: batchBody({
        events: [saleEvent({ payload: { saleReference: 'X'.repeat(900), lines: [] } })],
      }),
    });

    expect(response.statusCode).toBe(413);
    expect(response.json()).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(repository.commands).toHaveLength(0);
    await app.close();
  });

  it('returns committed batch state and scopes the lookup to the terminal store', async () => {
    const repository = new FakeRepository();
    repository.batch = {
      batchId: BATCH_ID,
      terminalId: TERMINAL.terminalId,
      storeId: TERMINAL.storeId,
      status: 'ACCEPTED',
      payloadSha256: 'a'.repeat(64),
      eventCount: 1,
      clientCreatedAt: '2026-12-04T15:00:00.000Z',
      receivedAt: '2026-12-04T15:00:01.000Z',
      startedAt: null,
      completedAt: null,
      attemptCount: 0,
      lastErrorCode: null,
      counts: { stored: 1, applied: 0, pending: 1, rejected: 0, quarantined: 0 },
    };
    const app = appWith(repository);

    const response = await app.inject({
      method: 'GET',
      url: `/api/v1/pos/batches/${BATCH_ID}`,
      headers: authorization(),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ batchId: BATCH_ID, status: 'ACCEPTED' });
    expect(repository.batchLookups).toEqual([{ batchId: BATCH_ID, storeId: TERMINAL.storeId }]);
    await app.close();
  });

  it('reports a missing batch as 404 without leaking whether it exists elsewhere', async () => {
    const repository = new FakeRepository();
    const app = appWith(repository);

    const response = await app.inject({
      method: 'GET',
      url: `/api/v1/pos/batches/${BATCH_ID}`,
      headers: authorization(),
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: 'BATCH_NOT_FOUND' });
    await app.close();
  });

  it('returns event inspection for the terminal store', async () => {
    const repository = new FakeRepository();
    repository.event = {
      event: {
        eventId: EVENT_ID,
        batchId: BATCH_ID,
        terminalId: TERMINAL.terminalId,
        storeId: TERMINAL.storeId,
        terminalSequence: '1',
        schemaVersion: 1,
        eventType: 'sale',
        occurredAt: '2026-12-04T14:58:00.000Z',
        receivedAt: '2026-12-04T15:00:01.000Z',
        currencyCode: 'USD',
        amountMinor: '1250',
        referenceEventId: null,
        customerId: null,
        giftCardId: null,
        payload: { saleReference: 'SALE-5001', lines: [] },
        payloadSha256: 'b'.repeat(64),
      },
      processing: {
        status: 'RECEIVED',
        reasonCode: null,
        reasonDetail: null,
        attempts: 0,
        postingBusinessDay: null,
        processedAt: null,
      },
      dependencies: [],
      postings: [],
    };
    const app = appWith(repository);

    const response = await app.inject({
      method: 'GET',
      url: `/api/v1/pos/events/${EVENT_ID}`,
      headers: authorization(),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      event: { eventId: EVENT_ID, batchId: BATCH_ID },
      processing: { status: 'RECEIVED' },
      dependencies: [],
      postings: [],
    });
    await app.close();
  });

  it('reports a missing event as 404', async () => {
    const repository = new FakeRepository();
    const app = appWith(repository);

    const response = await app.inject({
      method: 'GET',
      url: `/api/v1/pos/events/${EVENT_ID}`,
      headers: authorization(),
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: 'EVENT_NOT_FOUND' });
    await app.close();
  });
});
