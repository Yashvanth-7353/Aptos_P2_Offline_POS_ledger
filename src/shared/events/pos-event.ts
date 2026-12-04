import { z } from 'zod';

import { AppError } from '../errors/app-error.js';
import { hashCanonical } from '../hashing/canonical-json.js';

/**
 * Versioned POS event contracts (schema version 1).
 *
 * Every event is validated before it is hashed or persisted. The envelope carries the identity and
 * time fields that the ledger stores in `pos_events`; `payload` carries the event-specific facts.
 * Amounts and quantities are decimal integer strings, never JSON numbers, so a value above
 * `Number.MAX_SAFE_INTEGER` survives transport exactly. POS amounts are non-negative magnitudes;
 * the financial posting type decides the sign of the effect.
 */

export const POS_EVENT_TYPES = [
  'sale',
  'return',
  'void',
  'giftcard_redeem',
  'loyalty_earn',
  'loyalty_burn',
] as const;

export type PosEventType = (typeof POS_EVENT_TYPES)[number];

const UUID = z.uuid();
const NON_NEGATIVE_INTEGER = z
  .string()
  .regex(/^(0|[1-9]\d*)$/, 'must be a non-negative decimal integer string');
const POSITIVE_INTEGER = z
  .string()
  .regex(/^[1-9]\d*$/, 'must be a positive decimal integer string');
const CURRENCY = z.string().regex(/^[A-Z]{3}$/, 'must be a three-letter uppercase currency code');
const INSTANT = z
  .string()
  .refine(isIsoInstant, 'must be an ISO-8601 instant with an explicit offset');
const REFERENCE = z.string().min(1).max(128);

const envelopeShape = {
  eventId: UUID,
  terminalSequence: POSITIVE_INTEGER,
  schemaVersion: z.literal(1),
  occurredAt: INSTANT,
  referenceEventId: UUID.nullable(),
  customerId: z.string().min(1).max(128).nullable(),
  giftCardId: z.string().min(1).max(128).nullable(),
};

const saleLine = z.object({
  saleLineId: z.string().min(1).max(64),
  sku: z.string().min(1).max(64),
  quantity: POSITIVE_INTEGER,
  amountMinor: NON_NEGATIVE_INTEGER,
});

const saleEvent = z.object({
  ...envelopeShape,
  eventType: z.literal('sale'),
  currencyCode: CURRENCY,
  amountMinor: NON_NEGATIVE_INTEGER,
  payload: z.object({
    saleReference: z.string().min(1).max(64),
    lines: z.array(saleLine).min(1),
  }),
});

const returnLine = z.object({
  saleLineId: z.string().min(1).max(64),
  quantity: POSITIVE_INTEGER,
  amountMinor: NON_NEGATIVE_INTEGER,
});

const returnEvent = z.object({
  ...envelopeShape,
  eventType: z.literal('return'),
  currencyCode: CURRENCY,
  amountMinor: NON_NEGATIVE_INTEGER,
  payload: z.object({
    lines: z.array(returnLine).min(1),
    reason: z.string().min(1).max(256).optional(),
  }),
});

const voidEvent = z.object({
  ...envelopeShape,
  eventType: z.literal('void'),
  currencyCode: CURRENCY,
  amountMinor: NON_NEGATIVE_INTEGER.nullable(),
  payload: z.object({
    reason: z.string().min(1).max(256).optional(),
  }),
});

const giftCardRedeemEvent = z.object({
  ...envelopeShape,
  eventType: z.literal('giftcard_redeem'),
  currencyCode: CURRENCY,
  amountMinor: POSITIVE_INTEGER,
  giftCardId: REFERENCE,
  payload: z.object({
    mode: z.enum(['ONLINE', 'OFFLINE']),
    leaseId: UUID.optional(),
    offlineRedemptionId: UUID.optional(),
  }),
});

const loyaltyPayload = z.object({
  replicaId: z.string().min(1).max(64),
  points: POSITIVE_INTEGER,
  cumulativeComponentAfter: NON_NEGATIVE_INTEGER,
});

const loyaltyEarnEvent = z.object({
  ...envelopeShape,
  eventType: z.literal('loyalty_earn'),
  currencyCode: z.null(),
  amountMinor: z.null(),
  customerId: REFERENCE,
  payload: loyaltyPayload,
});

const loyaltyBurnEvent = z.object({
  ...envelopeShape,
  eventType: z.literal('loyalty_burn'),
  currencyCode: z.null(),
  amountMinor: z.null(),
  customerId: REFERENCE,
  payload: loyaltyPayload,
});

const eventShape = z.discriminatedUnion('eventType', [
  saleEvent,
  returnEvent,
  voidEvent,
  giftCardRedeemEvent,
  loyaltyEarnEvent,
  loyaltyBurnEvent,
]);

/**
 * Cross-field invariants that no single property can express:
 * - a sale/return header amount must equal the sum of its line amounts;
 * - line identities must be unique so a return can name one;
 * - a return or void must reference the sale it depends on;
 * - an offline card redemption must name the lease it draws from.
 */
export const posEventSchema = eventShape.superRefine((event, ctx) => {
  if (event.eventType === 'sale' || event.eventType === 'return') {
    // A field that already failed basic validation is still present in the refinement input, so
    // convert only values that are genuinely decimal integers. Otherwise `BigInt` would throw and
    // the caller would see a SyntaxError instead of a validation error.
    const headerAmount = decimalMinorUnits(event.amountMinor);
    const lineAmounts = event.payload.lines.map((line) => decimalMinorUnits(line.amountMinor));

    if (headerAmount !== null && lineAmounts.every((amount) => amount !== null)) {
      const lineTotal = lineAmounts.reduce((total, amount) => total + (amount ?? 0n), 0n);

      if (lineTotal !== headerAmount) {
        ctx.addIssue({
          code: 'custom',
          path: ['amountMinor'],
          message: 'must equal the sum of line amountMinor values',
        });
      }
    }

    const lineIds = new Set(event.payload.lines.map((line) => line.saleLineId));
    if (lineIds.size !== event.payload.lines.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['payload', 'lines'],
        message: 'saleLineId values must be unique within an event',
      });
    }
  }

  if (
    (event.eventType === 'return' || event.eventType === 'void') &&
    event.referenceEventId === null
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['referenceEventId'],
      message: `a ${event.eventType} must reference the original sale event`,
    });
  }

  if (
    event.eventType === 'giftcard_redeem' &&
    event.payload.mode === 'OFFLINE' &&
    event.payload.leaseId === undefined
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['payload', 'leaseId'],
      message: 'an offline redemption must name its gift-card lease',
    });
  }
});

export type PosEvent = z.infer<typeof posEventSchema>;

/** Validate an untrusted event and throw a typed error whose details list safe issue paths. */
export function parsePosEvent(input: unknown): PosEvent {
  const result = posEventSchema.safeParse(input);

  if (!result.success) {
    throw new AppError('VALIDATION_ERROR', 'Invalid POS event', {
      details: result.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
  }

  return result.data;
}

/**
 * Canonical payload identity: the SHA-256 of the validated event's canonical JSON. Two uploads of
 * the same event ID with the same hash are retries; the same ID with a different hash is an
 * integrity conflict.
 */
export function hashPosEvent(event: PosEvent): string {
  return hashCanonical(event);
}

function decimalMinorUnits(value: unknown): bigint | null {
  return typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value) ? BigInt(value) : null;
}

function isIsoInstant(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    return false;
  }

  return !Number.isNaN(Date.parse(value));
}
