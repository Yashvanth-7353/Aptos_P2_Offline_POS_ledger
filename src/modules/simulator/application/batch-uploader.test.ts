import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AppError } from '../../../shared/errors/app-error.js';
import { LocalDatabase } from '../infrastructure/local-database.js';
import { LocalEventStore, type LocalEventDraft } from '../infrastructure/local-event-store.js';
import { LocalOutboxRepository } from '../infrastructure/local-outbox-repository.js';
import type { BatchAcceptance, BatchSubmission, BatchTransport } from './batch-transport.js';
import { BatchUploader } from './batch-uploader.js';

const TERMINAL = 'TERMINAL-A';
const STORE = 'STORE-1';
const START = new Date('2026-12-04T10:00:00.000Z');

class FakeTransport implements BatchTransport {
  readonly submissions: BatchSubmission[] = [];
  #handler: (submission: BatchSubmission) => Promise<BatchAcceptance>;

  constructor(handler?: (submission: BatchSubmission) => Promise<BatchAcceptance>) {
    this.#handler =
      handler ??
      ((submission) =>
        Promise.resolve({
          batchId: submission.batchId,
          acknowledgedAt: '2026-12-04T10:00:00.000Z',
        }));
  }

  setHandler(handler: (submission: BatchSubmission) => Promise<BatchAcceptance>): void {
    this.#handler = handler;
  }

  send(submission: BatchSubmission): Promise<BatchAcceptance> {
    this.submissions.push(submission);
    return this.#handler(submission);
  }

  submissionAt(index: number): BatchSubmission {
    const submission = this.submissions[index];

    if (submission === undefined) {
      throw new Error(`No submission at index ${index}`);
    }

    return submission;
  }
}

let directory: string;
let now: Date;
let database: LocalDatabase;
let store: LocalEventStore;
let outbox: LocalOutboxRepository;
let transport: FakeTransport;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'aptos-uploader-'));
  now = new Date(START);
  database = new LocalDatabase({ path: databasePath(), now: () => now });
  store = new LocalEventStore(database);
  outbox = new LocalOutboxRepository(database);
  transport = new FakeTransport();
});

afterEach(async () => {
  database.close();
  await rm(directory, { recursive: true, force: true });
});

function databasePath(): string {
  return join(directory, 'terminal.sqlite');
}

function uploader(options: { maxEvents?: number; maxBytes?: number } = {}): BatchUploader {
  return new BatchUploader(outbox, transport, () => now, {
    random: () => 0.5,
    ...options,
  });
}

function saleDraft(): LocalEventDraft {
  return {
    eventId: randomUUID(),
    terminalId: TERMINAL,
    storeId: STORE,
    schemaVersion: 1,
    eventType: 'sale',
    occurredAt: '2026-12-04T10:15:00.000Z',
    referenceEventId: null,
    customerId: null,
    giftCardId: null,
    currencyCode: 'USD',
    amountMinor: '1250',
    payload: {
      saleReference: 'SALE-1',
      lines: [{ saleLineId: 'L1', sku: 'SKU-1', quantity: '1', amountMinor: '1250' }],
    },
  };
}

function record(count: number): string[] {
  return Array.from({ length: count }, () => store.recordEvent(saleDraft()).event.eventId);
}

function restart(): void {
  database.close();
  database = new LocalDatabase({ path: databasePath(), now: () => now });
  store = new LocalEventStore(database);
  outbox = new LocalOutboxRepository(database);
}

function outboxRows(): { status: string; attempt: number; acknowledgedAt: string | null }[] {
  const rows = database.connection
    .prepare('SELECT status, attempt_count, acknowledged_at FROM event_outbox ORDER BY rowid')
    .all() as { status: string; attempt_count: bigint | number; acknowledged_at: string | null }[];

  return rows.map((row) => ({
    status: row.status,
    attempt: Number(row.attempt_count),
    acknowledgedAt: row.acknowledged_at,
  }));
}

describe('BatchUploader', () => {
  it('keeps offline events pending and survives a restart', async () => {
    const upload = uploader();
    upload.setMode('OFFLINE');
    record(3);

    await expect(upload.uploadNextBatch()).resolves.toEqual({ kind: 'OFFLINE', pending: 3 });
    expect(transport.submissions).toHaveLength(0);

    restart();
    const afterRestart = uploader();
    afterRestart.setMode('OFFLINE');

    await expect(afterRestart.uploadNextBatch()).resolves.toEqual({
      kind: 'OFFLINE',
      pending: 3,
    });
    expect(outbox.countPending()).toBe(3);
  });

  it('acknowledges a batch only after the transport accepted it', async () => {
    record(2);

    await expect(uploader().uploadNextBatch()).resolves.toEqual({
      kind: 'ACKNOWLEDGED',
      batchId: expect.any(String) as unknown,
      eventCount: 2,
    });

    expect(transport.submissions).toHaveLength(1);
    expect(outbox.countPending()).toBe(0);
    expect(outboxRows().every((row) => row.status === 'ACKNOWLEDGED')).toBe(true);
    expect(outboxRows().every((row) => row.acknowledgedAt !== null)).toBe(true);

    restart();
    expect(outbox.countPending()).toBe(0);
  });

  it('retries a lost response with the same IDs and payload', async () => {
    record(2);
    transport.setHandler(() => Promise.reject(new AppError('DATABASE_UNAVAILABLE', 'lost')));

    const upload = uploader();
    const failed = await upload.uploadNextBatch();

    expect(failed.kind).toBe('SCHEDULED');
    expect(outbox.countPending()).toBe(2);
    expect(outboxRows()).toEqual([
      { status: 'PENDING', attempt: 1, acknowledgedAt: null },
      { status: 'PENDING', attempt: 1, acknowledgedAt: null },
    ]);

    // The batch is not due yet, so a tight caller loop must not send it again.
    await expect(upload.uploadNextBatch()).resolves.toEqual({ kind: 'IDLE' });
    expect(transport.submissions).toHaveLength(1);

    now = new Date(now.getTime() + 60_000);
    transport.setHandler((submission) =>
      Promise.resolve({ batchId: submission.batchId, acknowledgedAt: now.toISOString() }),
    );

    await expect(upload.uploadNextBatch()).resolves.toEqual({
      kind: 'ACKNOWLEDGED',
      batchId: expect.any(String) as unknown,
      eventCount: 2,
    });

    const first = transport.submissionAt(0);
    const second = transport.submissionAt(1);

    expect(second.batchId).toBe(first.batchId);
    expect(second.events.map((event) => event.eventId)).toEqual(
      first.events.map((event) => event.eventId),
    );
    expect(second.payloadSha256).toBe(first.payloadSha256);
    expect(outbox.countPending()).toBe(0);
  });

  it('keeps the batch identity across a restart after a failed upload', async () => {
    record(2);
    transport.setHandler(() => Promise.reject(new AppError('DATABASE_UNAVAILABLE', 'lost')));

    const failed = await uploader().uploadNextBatch();
    expect(failed.kind).toBe('SCHEDULED');

    restart();
    now = new Date(now.getTime() + 60_000);
    transport.setHandler((submission) =>
      Promise.resolve({ batchId: submission.batchId, acknowledgedAt: now.toISOString() }),
    );

    await expect(uploader().uploadNextBatch()).resolves.toMatchObject({ kind: 'ACKNOWLEDGED' });

    expect(transport.submissionAt(1).batchId).toBe(transport.submissionAt(0).batchId);
    expect(transport.submissionAt(1).payloadSha256).toBe(transport.submissionAt(0).payloadSha256);
  });

  it('bounds the batch by event count', async () => {
    const eventIds = record(5);
    const upload = uploader({ maxEvents: 2 });

    for (let round = 0; round < 3; round += 1) {
      await upload.uploadNextBatch();
    }

    expect(transport.submissions.map((submission) => submission.events.length)).toEqual([2, 2, 1]);
    expect(transport.submissionAt(0).batchId).not.toBe(transport.submissionAt(1).batchId);

    const sentIds = transport.submissions.flatMap((submission) =>
      submission.events.map((event) => event.eventId),
    );

    expect(sentIds).toEqual(eventIds);
    expect(outbox.countPending()).toBe(0);
  });

  it('bounds the batch by bytes and keeps the rest for the next batch', async () => {
    record(2);
    const upload = uploader({ maxBytes: 1 });

    await expect(upload.uploadNextBatch()).resolves.toMatchObject({
      kind: 'ACKNOWLEDGED',
      eventCount: 1,
    });
    expect(transport.submissionAt(0).events).toHaveLength(1);
    expect(outbox.countPending()).toBe(1);

    await expect(upload.uploadNextBatch()).resolves.toMatchObject({
      kind: 'ACKNOWLEDGED',
      eventCount: 1,
    });
    expect(transport.submissionAt(1).batchId).not.toBe(transport.submissionAt(0).batchId);
    expect(outbox.countPending()).toBe(0);
  });

  it('does not acknowledge a batch the API rejected as a conflict', async () => {
    record(2);
    transport.setHandler(() =>
      Promise.reject(new AppError('EVENT_ID_PAYLOAD_CONFLICT', 'conflict')),
    );

    await expect(uploader().uploadNextBatch()).resolves.toMatchObject({
      kind: 'SCHEDULED',
      errorCode: 'EVENT_ID_PAYLOAD_CONFLICT',
    });

    expect(outbox.countPending()).toBe(2);
    expect(outboxRows().every((row) => row.status === 'PENDING')).toBe(true);
  });
});
