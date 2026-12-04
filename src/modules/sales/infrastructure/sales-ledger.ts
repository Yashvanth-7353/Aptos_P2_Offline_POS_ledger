import { randomUUID } from 'node:crypto';

import type { PoolClient } from 'pg';

import { AppError } from '../../../shared/errors/app-error.js';
import {
  lockStoreLedger,
  STORE_DAY_TOTALS_PROJECTION,
} from '../../business-days/infrastructure/business-day-ledger.js';

/**
 * Shared financial-ledger writes for the sales module.
 *
 * Sale, return and void processors all append immutable postings and move the store-day projection
 * through these helpers, so the sequence allocation and bucket arithmetic exist once
 * (`STACK.md` §5.4, §5.5).
 */

export const PROJECTION_NAME = STORE_DAY_TOTALS_PROJECTION;

// The store clock is owned by the stores module; re-exported here so existing imports keep working.
export {
  loadStoreClock as loadStore,
  type StoreClock,
} from '../../stores/infrastructure/store-clock.js';

export { lockStoreLedger };

export type PostingType = 'SALE' | 'RETURN' | 'VOID_REVERSAL' | 'LATE_ADJUSTMENT';
export type PostingCategory = 'SALES' | 'RETURNS' | 'VOIDS' | 'ADJUSTMENTS';

export interface AppendPostingInput {
  readonly sourceEventId: string;
  readonly postingLineKey: string;
  readonly postingType: PostingType;
  readonly category: PostingCategory;
  readonly signedAmountMinor: string;
  readonly storeId: string;
  readonly originalBusinessDay: string;
  readonly postingBusinessDay: string;
  readonly currencyCode: string;
  readonly referencePostingId?: string;
}

/** Append one immutable posting and return the store-day business day it was booked into. */
export async function appendPosting(
  client: PoolClient,
  input: AppendPostingInput,
): Promise<string> {
  const sequence = await nextPartitionSequence(client, input.storeId);

  await client.query(
    `INSERT INTO financial_postings (
       posting_id, source_event_id, posting_line_key, store_id, original_business_day,
       posting_business_day, currency_code, posting_type, category, signed_amount_minor,
       partition_sequence, reference_posting_id
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      randomUUID(),
      input.sourceEventId,
      input.postingLineKey,
      input.storeId,
      input.originalBusinessDay,
      input.postingBusinessDay,
      input.currencyCode,
      input.postingType,
      input.category,
      input.signedAmountMinor,
      sequence,
      input.referencePostingId ?? null,
    ],
  );

  return input.postingBusinessDay;
}

/**
 * Move one projection bucket.
 *
 * `SALES` adds the positive sale amount; `RETURNS` and `VOIDS` add a positive magnitude and reduce
 * net sales; `ADJUSTMENTS` adds the signed late amount directly (`STACK.md` §5.4).
 */
export async function applyProjection(
  client: PoolClient,
  input: {
    readonly storeId: string;
    readonly businessDay: string;
    readonly currencyCode: string;
    readonly category: PostingCategory;
    readonly magnitudeMinor: string;
  },
): Promise<void> {
  const generationId = await ensureActiveGeneration(client);

  switch (input.category) {
    case 'SALES':
      await client.query(
        `INSERT INTO store_day_totals (
           generation_id, store_id, business_day, currency_code, sales_minor, net_sales_minor
         ) VALUES ($1, $2, $3, $4, $5, $5)
         ON CONFLICT (generation_id, store_id, business_day, currency_code)
         DO UPDATE SET
           sales_minor = store_day_totals.sales_minor + EXCLUDED.sales_minor,
           net_sales_minor = store_day_totals.net_sales_minor + EXCLUDED.net_sales_minor`,
        [generationId, input.storeId, input.businessDay, input.currencyCode, input.magnitudeMinor],
      );
      return;
    case 'RETURNS':
      await client.query(
        `INSERT INTO store_day_totals (
           generation_id, store_id, business_day, currency_code, returns_minor, net_sales_minor
         ) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (generation_id, store_id, business_day, currency_code)
         DO UPDATE SET
           returns_minor = store_day_totals.returns_minor + EXCLUDED.returns_minor,
           net_sales_minor = store_day_totals.net_sales_minor + EXCLUDED.net_sales_minor`,
        [
          generationId,
          input.storeId,
          input.businessDay,
          input.currencyCode,
          input.magnitudeMinor,
          `-${input.magnitudeMinor}`,
        ],
      );
      return;
    case 'VOIDS':
      await client.query(
        `INSERT INTO store_day_totals (
           generation_id, store_id, business_day, currency_code, voids_minor, net_sales_minor
         ) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (generation_id, store_id, business_day, currency_code)
         DO UPDATE SET
           voids_minor = store_day_totals.voids_minor + EXCLUDED.voids_minor,
           net_sales_minor = store_day_totals.net_sales_minor + EXCLUDED.net_sales_minor`,
        [
          generationId,
          input.storeId,
          input.businessDay,
          input.currencyCode,
          input.magnitudeMinor,
          `-${input.magnitudeMinor}`,
        ],
      );
      return;
    case 'ADJUSTMENTS':
      await client.query(
        `INSERT INTO store_day_totals (
           generation_id, store_id, business_day, currency_code, adjustments_minor, net_sales_minor
         ) VALUES ($1, $2, $3, $4, $5, $5)
         ON CONFLICT (generation_id, store_id, business_day, currency_code)
         DO UPDATE SET
           adjustments_minor = store_day_totals.adjustments_minor + EXCLUDED.adjustments_minor,
           net_sales_minor = store_day_totals.net_sales_minor + EXCLUDED.net_sales_minor`,
        [generationId, input.storeId, input.businessDay, input.currencyCode, input.magnitudeMinor],
      );
      return;
  }
}

async function nextPartitionSequence(client: PoolClient, storeId: string): Promise<string> {
  // The caller holds the store ledger lock (`lockStoreLedger`), so a plain increment is safe and
  // the committed per-store sequence is still allocated inside the posting transaction.
  const result = await client.query<{ last_committed_sequence: string }>(
    `UPDATE projection_partition_offsets
        SET last_committed_sequence = last_committed_sequence + 1
      WHERE projection_name = $1 AND partition_key = $2
      RETURNING last_committed_sequence::text AS last_committed_sequence`,
    [PROJECTION_NAME, storeId],
  );
  const row = result.rows[0];

  if (row === undefined) {
    throw new AppError(
      'INTERNAL_ERROR',
      'The store ledger lock must be held before a posting can be appended',
    );
  }

  return row.last_committed_sequence;
}

/**
 * Return the active store-day projection generation, creating the first one on demand.
 *
 * The advisory lock serializes first use across API replicas and workers.
 */
export async function ensureActiveGeneration(client: PoolClient): Promise<string> {
  const found = await findActiveGeneration(client);

  if (found !== undefined) {
    return found;
  }

  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
    `projection:${PROJECTION_NAME}`,
  ]);

  const afterLock = await findActiveGeneration(client);

  if (afterLock !== undefined) {
    return afterLock;
  }

  const generationId = randomUUID();
  await client.query(
    `INSERT INTO projection_generations (generation_id, projection_name, status, completed_at)
     VALUES ($1, $2, 'ACTIVE', clock_timestamp())`,
    [generationId, PROJECTION_NAME],
  );
  await client.query(
    `INSERT INTO active_projection_generation (projection_name, generation_id)
     VALUES ($1, $2)`,
    [PROJECTION_NAME, generationId],
  );

  return generationId;
}

async function findActiveGeneration(client: PoolClient): Promise<string | undefined> {
  const result = await client.query<{ generation_id: string }>(
    `SELECT generation_id FROM active_projection_generation WHERE projection_name = $1`,
    [PROJECTION_NAME],
  );

  return result.rows[0]?.generation_id;
}
