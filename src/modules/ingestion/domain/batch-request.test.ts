import { describe, expect, it } from 'vitest';

import { canonicalJson, hashCanonical } from '../../../shared/hashing/canonical-json.js';
import { canonicalBatchPayload, parseBatchRequest } from './batch-request.js';

/**
 * Unit tests for untrusted batch validation.
 *
 * These rules run before any database work, so a malformed batch can never cause a partial write.
 */

const BATCH_ID = '018f0000-0000-7000-8000-000000000001';
const EVENT_ID = '018f0000-0000-7000-8000-000000000101';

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
    terminalId: 'TERMINAL-A',
    clientCreatedAt: '2026-12-04T15:00:00Z',
    events: [saleEvent()],
    ...overrides,
  };
}

function parse(body: unknown, maxEvents = 10) {
  return parseBatchRequest(body, { maxEvents });
}

describe('parseBatchRequest', () => {
  it('returns typed events and keeps envelope fields', () => {
    const parsed = parse(batchBody());

    expect(parsed.batchId).toBe(BATCH_ID);
    expect(parsed.terminalId).toBe('TERMINAL-A');
    expect(parsed.clientCreatedAt).toBe('2026-12-04T15:00:00Z');
    expect(parsed.events).toHaveLength(1);
    expect(parsed.events[0]?.eventId).toBe(EVENT_ID);
    expect(parsed.events[0]?.eventType).toBe('sale');
  });

  it('accepts a batch without clientCreatedAt', () => {
    const body = batchBody();
    delete body['clientCreatedAt'];

    expect(parse(body).clientCreatedAt).toBeNull();
  });

  it('rejects an empty batch and a non-UUID batch id', () => {
    expect(() => parse(batchBody({ events: [] }))).toThrowError(
      expect.objectContaining({ code: 'VALIDATION_ERROR' }),
    );
    expect(() => parse(batchBody({ batchId: 'not-a-uuid' }))).toThrowError(
      expect.objectContaining({ code: 'VALIDATION_ERROR' }),
    );
  });

  it('rejects more events than the configured bound and names the limit', () => {
    const events = [
      saleEvent(),
      saleEvent({ eventId: '018f0000-0000-7000-8000-000000000102', terminalSequence: '2' }),
    ];

    try {
      parse(batchBody({ events }), 1);
      expect.unreachable('the second event should exceed the bound');
    } catch (error) {
      expect(error).toMatchObject({
        code: 'VALIDATION_ERROR',
        details: { maxEvents: 1, received: 2 },
      });
    }
  });

  it('prefixes every nested validation path with its event index', () => {
    const invalid = saleEvent({ amountMinor: 1250 });

    try {
      parse(batchBody({ events: [saleEvent(), invalid] }));
      expect.unreachable('a JSON number must not be accepted as money');
    } catch (error) {
      expect(error).toMatchObject({ code: 'VALIDATION_ERROR' });
      const details = (error as { details: { path: string }[] }).details;
      expect(details.some((issue) => issue.path === 'events.1.amountMinor')).toBe(true);
    }
  });

  it('rejects a sale whose header amount differs from its lines', () => {
    const event = saleEvent({ amountMinor: '1300' });

    expect(() => parse(batchBody({ events: [event] }))).toThrowError(
      expect.objectContaining({ code: 'VALIDATION_ERROR' }),
    );
  });

  it('rejects duplicate event ids and duplicate terminal sequences', () => {
    const first = saleEvent();
    const duplicateId = saleEvent({ terminalSequence: '2' });
    const duplicateSequence = saleEvent({ eventId: '018f0000-0000-7000-8000-000000000103' });

    expect(() => parse(batchBody({ events: [first, duplicateId] }))).toThrowError(
      expect.objectContaining({ code: 'VALIDATION_ERROR' }),
    );
    expect(() => parse(batchBody({ events: [first, duplicateSequence] }))).toThrowError(
      expect.objectContaining({ code: 'VALIDATION_ERROR' }),
    );
  });

  it('rejects an instant without an offset', () => {
    expect(() =>
      parse(batchBody({ events: [saleEvent({ occurredAt: '2026-12-04 14:58:00' })] })),
    ).toThrowError(expect.objectContaining({ code: 'VALIDATION_ERROR' }));
  });

  it('builds the canonical payload with the store derived outside the request', () => {
    const parsed = parse(batchBody());
    const payload = canonicalBatchPayload(parsed, 'STORE-9');

    expect(payload.storeId).toBe('STORE-9');
    expect(payload.terminalId).toBe('TERMINAL-A');
    expect(hashCanonical(payload)).toMatch(/^[0-9a-f]{64}$/);
    expect(Buffer.byteLength(canonicalJson(payload), 'utf8')).toBeGreaterThan(0);
  });
});
