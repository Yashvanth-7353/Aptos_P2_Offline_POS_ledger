import { describe, expect, it } from 'vitest';

import { AppError } from '../errors/app-error.js';
import { POS_EVENT_TYPES, hashPosEvent, parsePosEvent } from './pos-event.js';

const SALE_EVENT_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const LEASE_ID = '9c858901-8a57-4791-81fe-4c455b099bc9';

const envelope = {
  eventId: 'a8098c1a-f86e-11da-bd1a-00112444be1e',
  terminalSequence: '42',
  schemaVersion: 1,
  occurredAt: '2026-12-04T10:15:00.000Z',
  referenceEventId: null,
  customerId: null,
  giftCardId: null,
} as const;

const saleEvent = {
  ...envelope,
  eventType: 'sale',
  currencyCode: 'USD',
  amountMinor: '1250',
  payload: {
    saleReference: 'SALE-1',
    lines: [{ saleLineId: 'L1', sku: 'SKU-1', quantity: '1', amountMinor: '1250' }],
  },
};

const returnEvent = {
  ...envelope,
  eventType: 'return',
  referenceEventId: SALE_EVENT_ID,
  currencyCode: 'USD',
  amountMinor: '500',
  payload: { lines: [{ saleLineId: 'L1', quantity: '1', amountMinor: '500' }] },
};

const voidEvent = {
  ...envelope,
  eventType: 'void',
  referenceEventId: SALE_EVENT_ID,
  currencyCode: 'USD',
  amountMinor: null,
  payload: { reason: 'cashier error' },
};

const giftCardEvent = {
  ...envelope,
  eventType: 'giftcard_redeem',
  giftCardId: 'CARD-1',
  currencyCode: 'USD',
  amountMinor: '2500',
  payload: { mode: 'ONLINE' },
};

const loyaltyEvent = {
  ...envelope,
  eventType: 'loyalty_earn',
  customerId: 'CUSTOMER-1',
  currencyCode: null,
  amountMinor: null,
  payload: { replicaId: 'TERMINAL-1', points: '500', cumulativeComponentAfter: '500' },
};

function expectInvalid(input: unknown): AppError {
  try {
    parsePosEvent(input);
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    const appError = error as AppError;
    expect(appError.code).toBe('VALIDATION_ERROR');
    return appError;
  }

  throw new Error('expected the event to be rejected');
}

describe('posEventSchema', () => {
  it('accepts a valid event of each of the six types', () => {
    const events = [
      saleEvent,
      returnEvent,
      voidEvent,
      giftCardEvent,
      loyaltyEvent,
      { ...loyaltyEvent, eventType: 'loyalty_burn' },
    ];

    for (const event of events) {
      expect(parsePosEvent(event).eventType).toBe(event.eventType);
    }

    expect(POS_EVENT_TYPES).toHaveLength(6);
  });

  it('rejects an unknown event type', () => {
    expectInvalid({ ...saleEvent, eventType: 'refund' });
  });

  it('rejects an unsupported schema version', () => {
    expectInvalid({ ...saleEvent, schemaVersion: 2 });
  });

  it('rejects missing or malformed payload fields', () => {
    const withoutReference = {
      ...saleEvent,
      payload: { lines: saleEvent.payload.lines },
    };

    expectInvalid(withoutReference);
    expectInvalid({ ...saleEvent, payload: { ...saleEvent.payload, lines: [] } });
  });

  it('rejects amounts that are JSON numbers, decimals or negative', () => {
    expectInvalid({ ...saleEvent, amountMinor: 1250 });
    expectInvalid({ ...saleEvent, amountMinor: '12.50' });
    expectInvalid({ ...saleEvent, amountMinor: '-1250' });
  });

  it('rejects a header amount that differs from the line total', () => {
    const error = expectInvalid({ ...saleEvent, amountMinor: '1200' });
    const details = error.details as { path: string; message: string }[];

    expect(details.some((detail) => detail.path === 'amountMinor')).toBe(true);
    expect(details.find((detail) => detail.path === 'amountMinor')?.message).toContain('sum');
  });

  it('rejects duplicate sale line identities', () => {
    const error = expectInvalid({
      ...saleEvent,
      payload: {
        ...saleEvent.payload,
        lines: [
          { saleLineId: 'L1', sku: 'SKU-1', quantity: '1', amountMinor: '1250' },
          { saleLineId: 'L1', sku: 'SKU-1', quantity: '1', amountMinor: '0' },
        ],
      },
    });

    expect(error.details).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: 'payload.lines' })]),
    );
  });

  it('requires a return or void to reference the original sale', () => {
    expectInvalid({ ...returnEvent, referenceEventId: null });
    expectInvalid({ ...voidEvent, referenceEventId: null });
  });

  it('requires an offline card redemption to name its lease', () => {
    expectInvalid({ ...giftCardEvent, payload: { mode: 'OFFLINE' } });

    const offline = parsePosEvent({
      ...giftCardEvent,
      payload: { mode: 'OFFLINE', leaseId: LEASE_ID },
    });

    expect(offline.eventType).toBe('giftcard_redeem');
  });

  it('rejects a loyalty event carrying money fields', () => {
    expectInvalid({ ...loyaltyEvent, currencyCode: 'USD' });
    expectInvalid({ ...loyaltyEvent, amountMinor: '100' });
  });

  it('requires occurredAt to carry an explicit offset', () => {
    expectInvalid({ ...saleEvent, occurredAt: '2026-12-04T10:15:00' });

    expect(
      parsePosEvent({ ...saleEvent, occurredAt: '2026-12-04T15:45:00+05:30' }).occurredAt,
    ).toBe('2026-12-04T15:45:00+05:30');
  });

  it('reports safe issue paths without echoing payload values', () => {
    const error = expectInvalid({ ...saleEvent, payload: {} });
    const details = error.details as { path: string; message: string }[];

    expect(details.length).toBeGreaterThan(0);
    for (const detail of details) {
      expect(Object.keys(detail).sort()).toEqual(['message', 'path']);
    }
    expect(JSON.stringify(details)).not.toContain('1250');
  });
});

describe('hashPosEvent', () => {
  it('produces the same hash regardless of object key order', () => {
    const ordered = parsePosEvent(saleEvent);
    const reordered = parsePosEvent({
      payload: {
        lines: [{ amountMinor: '1250', quantity: '1', saleLineId: 'L1', sku: 'SKU-1' }],
        saleReference: 'SALE-1',
      },
      amountMinor: '1250',
      currencyCode: 'USD',
      eventType: 'sale',
      occurredAt: '2026-12-04T10:15:00.000Z',
      schemaVersion: 1,
      terminalSequence: '42',
      eventId: 'a8098c1a-f86e-11da-bd1a-00112444be1e',
      referenceEventId: null,
      customerId: null,
      giftCardId: null,
    });

    expect(hashPosEvent(ordered)).toBe(hashPosEvent(reordered));
    expect(hashPosEvent(ordered)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('changes when a business value changes', () => {
    const original = parsePosEvent(saleEvent);
    const changed = parsePosEvent({
      ...saleEvent,
      amountMinor: '1251',
      payload: {
        ...saleEvent.payload,
        lines: [{ ...saleEvent.payload.lines[0], amountMinor: '1251' }],
      },
    });

    expect(hashPosEvent(original)).not.toBe(hashPosEvent(changed));
  });
});
