import { z } from 'zod';

import { AppError } from '../../../shared/errors/app-error.js';

/**
 * Sale payload validation at processing time.
 *
 * Ingestion already validated the event against the versioned schema, but the processor reads the
 * payload back from PostgreSQL as untrusted JSON: a database that was written by an older code
 * version, a manual fixture or a bug must not be able to create a sale aggregate whose lines do not
 * add up to its header amount.
 */

const NON_NEGATIVE_INTEGER = z
  .string()
  .regex(/^(0|[1-9]\d*)$/, 'must be a non-negative decimal integer string');
const POSITIVE_INTEGER = z
  .string()
  .regex(/^[1-9]\d*$/, 'must be a positive decimal integer string');

const saleLineSchema = z.object({
  saleLineId: z.string().min(1).max(64),
  sku: z.string().min(1).max(64),
  quantity: POSITIVE_INTEGER,
  amountMinor: NON_NEGATIVE_INTEGER,
});

const salePayloadSchema = z.object({
  saleReference: z.string().min(1).max(64),
  lines: z.array(saleLineSchema).min(1),
});

export interface SaleLineFacts {
  readonly saleLineId: string;
  readonly sku: string;
  readonly quantity: string;
  readonly amountMinor: string;
}

export interface SaleFacts {
  readonly saleReference: string;
  readonly lines: readonly SaleLineFacts[];
}

/**
 * Validate the stored sale payload and prove its lines add up to the event's header amount.
 *
 * @throws AppError `BUSINESS_RULE_VIOLATION` when the payload is malformed or unbalanced.
 */
export function parseSaleFacts(payload: unknown, headerAmountMinor: string | null): SaleFacts {
  if (headerAmountMinor === null) {
    throw new AppError('BUSINESS_RULE_VIOLATION', 'A sale event must carry an amount');
  }

  const parsed = salePayloadSchema.safeParse(payload);

  if (!parsed.success) {
    throw new AppError('BUSINESS_RULE_VIOLATION', 'A sale event payload is invalid', {
      details: parsed.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
  }

  const lineTotal = parsed.data.lines.reduce((total, line) => total + BigInt(line.amountMinor), 0n);

  if (lineTotal !== BigInt(headerAmountMinor)) {
    throw new AppError('BUSINESS_RULE_VIOLATION', 'Sale line amounts must equal the event amount');
  }

  return parsed.data;
}
