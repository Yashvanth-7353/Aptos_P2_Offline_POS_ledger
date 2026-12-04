import { z } from 'zod';

import { AppError } from '../../../shared/errors/app-error.js';

/**
 * Return and void facts at processing time.
 *
 * Like sales, the payload is re-read from PostgreSQL and validated again. A return must name the
 * sale it corrects and its lines must add up to the amount being returned; a void needs the sale
 * reference only, because its financial amount comes from the stored sale aggregate.
 */

const NON_NEGATIVE_INTEGER = z
  .string()
  .regex(/^(0|[1-9]\d*)$/, 'must be a non-negative decimal integer string');
const POSITIVE_INTEGER = z
  .string()
  .regex(/^[1-9]\d*$/, 'must be a positive decimal integer string');

const returnLineSchema = z.object({
  saleLineId: z.string().min(1).max(64),
  quantity: POSITIVE_INTEGER,
  amountMinor: NON_NEGATIVE_INTEGER,
});

const returnPayloadSchema = z.object({
  lines: z.array(returnLineSchema).min(1),
  reason: z.string().min(1).max(256).optional(),
});

const voidPayloadSchema = z.object({
  reason: z.string().min(1).max(256).optional(),
});

export interface ReturnLineFacts {
  readonly saleLineId: string;
  readonly quantity: string;
  readonly amountMinor: string;
}

export interface ReturnFacts {
  readonly saleEventId: string;
  readonly amountMinor: string;
  readonly lines: readonly ReturnLineFacts[];
}

export interface VoidFacts {
  readonly saleEventId: string;
}

export function parseReturnFacts(
  payload: unknown,
  referenceEventId: string | null,
  amountMinor: string | null,
): ReturnFacts {
  const parsed = returnPayloadSchema.safeParse(payload);

  if (!parsed.success) {
    throw new AppError('BUSINESS_RULE_VIOLATION', 'A return event payload is invalid', {
      details: parsed.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
  }

  if (referenceEventId === null) {
    throw new AppError('BUSINESS_RULE_VIOLATION', 'A return must reference its sale');
  }

  if (amountMinor === null) {
    throw new AppError('BUSINESS_RULE_VIOLATION', 'A return must carry an amount');
  }

  const total = parsed.data.lines.reduce((sum, line) => sum + BigInt(line.amountMinor), 0n);

  if (total !== BigInt(amountMinor)) {
    throw new AppError(
      'BUSINESS_RULE_VIOLATION',
      'Return line amounts must equal the event amount',
    );
  }

  return { saleEventId: referenceEventId, amountMinor, lines: parsed.data.lines };
}

export function parseVoidFacts(payload: unknown, referenceEventId: string | null): VoidFacts {
  const parsed = voidPayloadSchema.safeParse(payload);

  if (!parsed.success) {
    throw new AppError('BUSINESS_RULE_VIOLATION', 'A void event payload is invalid', {
      details: parsed.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
  }

  if (referenceEventId === null) {
    throw new AppError('BUSINESS_RULE_VIOLATION', 'A void must reference its sale');
  }

  return { saleEventId: referenceEventId };
}
