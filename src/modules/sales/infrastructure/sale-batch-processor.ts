import { randomUUID } from 'node:crypto';

import type { PoolClient } from 'pg';

import { AppError } from '../../../shared/errors/app-error.js';
import { businessDayOf } from '../../../shared/time/business-day.js';
import {
  PermanentProcessingFailure,
  type BatchProcessingResult,
  type BatchProcessor,
  type ClaimedBatch,
  type ClaimedEvent,
  type EventStateUpdate,
} from '../../../workers/batch/batch-processor.js';
import { parseSaleFacts, type SaleFacts } from '../domain/sale-payload.js';

/**
 * Sale processing for the batch worker (`STACK.md` §5.3, §5.4).
 *
 * Inside the worker's transaction it creates the sale aggregate and line identities, appends one
 * immutable `SALE` posting per currency effect, advances the committed per-store posting sequence,
 * and updates the active store-day totals projection. Everything commits with the batch status.
 * Events of other types are left for their own processors (T020+).
 */

const PROJECTION_NAME = 'STORE_DAY_TOTALS';
const POSTING_LINE_KEY = 'SALE';
const POSTING_TYPE = 'SALE';

interface StoreRow {
  readonly timezone: string;
  readonly business_day_cutoff: string;
}

interface SaleAggregateRow {
  readonly original_business_day: string;
  readonly sale_reference: string;
  readonly store_id: string;
}

export class SaleBatchProcessor implements BatchProcessor {
  async process(batch: ClaimedBatch, client: PoolClient): Promise<BatchProcessingResult> {
    const store = await loadStore(client, batch.storeId);
    const eventUpdates: EventStateUpdate[] = [];

    for (const event of batch.events) {
      if (event.eventType !== 'sale') {
        continue;
      }

      const postingBusinessDay = await postSale(client, batch, event, store);
      eventUpdates.push({
        eventId: event.eventId,
        status: 'APPLIED',
        postingBusinessDay,
      });
    }

    return { eventUpdates };
  }
}

async function loadStore(client: PoolClient, storeId: string): Promise<StoreRow> {
  const result = await client.query<{ timezone: string; business_day_cutoff: string }>(
    `SELECT timezone, to_char(business_day_cutoff, 'HH24:MI') AS business_day_cutoff
       FROM stores
      WHERE store_id = $1`,
    [storeId],
  );
  const row = result.rows[0];

  if (row === undefined) {
    throw new PermanentProcessingFailure('BUSINESS_RULE_VIOLATION', `Unknown store ${storeId}`);
  }

  return row;
}

async function postSale(
  client: PoolClient,
  batch: ClaimedBatch,
  event: ClaimedEvent,
  store: StoreRow,
): Promise<string> {
  const facts = saleFacts(event);
  const originalBusinessDay = businessDayOf(
    new Date(event.occurredAt),
    store.timezone,
    store.business_day_cutoff,
  );
  const currencyCode = event.currencyCode;

  if (currencyCode === null || event.amountMinor === null) {
    throw new PermanentProcessingFailure(
      'BUSINESS_RULE_VIOLATION',
      'A sale event must carry a currency and an amount',
    );
  }

  const existing = await findSaleAggregate(client, event.eventId);

  if (existing !== undefined) {
    assertSameSale(existing, facts, batch.storeId);
    return ensurePosting(client, event, originalBusinessDay, currencyCode, batch.storeId);
  }

  const inserted = await client.query<SaleAggregateRow>(
    `INSERT INTO sale_aggregates (
       sale_event_id, sale_reference, store_id, currency_code, original_business_day,
       sale_amount_minor, status
     ) VALUES ($1, $2, $3, $4, $5, $6, 'OPEN')
     ON CONFLICT DO NOTHING
     RETURNING sale_reference, store_id, original_business_day::text AS original_business_day`,
    [
      event.eventId,
      facts.saleReference,
      batch.storeId,
      currencyCode,
      originalBusinessDay,
      event.amountMinor,
    ],
  );

  if (inserted.rows[0] === undefined) {
    // The only remaining conflict is the globally unique sale reference.
    throw new PermanentProcessingFailure(
      'BUSINESS_RULE_VIOLATION',
      `saleReference ${facts.saleReference} is already used by another sale`,
    );
  }

  for (const line of facts.lines) {
    await client.query(
      `INSERT INTO sale_line_aggregates (sale_event_id, sale_line_id, sold_quantity, sold_amount_minor)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (sale_event_id, sale_line_id) DO NOTHING`,
      [event.eventId, line.saleLineId, line.quantity, line.amountMinor],
    );
  }

  return ensurePosting(client, event, originalBusinessDay, currencyCode, batch.storeId);
}

async function findSaleAggregate(
  client: PoolClient,
  saleEventId: string,
): Promise<SaleAggregateRow | undefined> {
  const result = await client.query<SaleAggregateRow>(
    `SELECT sale_reference, store_id, original_business_day::text AS original_business_day
       FROM sale_aggregates WHERE sale_event_id = $1`,
    [saleEventId],
  );

  return result.rows[0];
}

function assertSameSale(existing: SaleAggregateRow, facts: SaleFacts, storeId: string): void {
  if (existing.store_id !== storeId || existing.sale_reference !== facts.saleReference) {
    throw new PermanentProcessingFailure(
      'EVENT_ID_PAYLOAD_CONFLICT',
      'The stored sale aggregate does not match the event',
    );
  }
}

async function ensurePosting(
  client: PoolClient,
  event: ClaimedEvent,
  originalBusinessDay: string,
  currencyCode: string,
  storeId: string,
): Promise<string> {
  const existing = await client.query<{ posting_business_day: string }>(
    `SELECT posting_business_day::text AS posting_business_day
       FROM financial_postings
      WHERE source_event_id = $1 AND posting_line_key = $2 AND posting_type = $3`,
    [event.eventId, POSTING_LINE_KEY, POSTING_TYPE],
  );
  const posted = existing.rows[0];

  if (posted !== undefined) {
    return posted.posting_business_day;
  }

  const generationId = await ensureActiveGeneration(client);
  const sequence = await nextPartitionSequence(client, storeId);

  // T019 posts to the original day. Posting to the next open day for a closed original day is the
  // late-adjustment path of T021.
  const postingBusinessDay = originalBusinessDay;

  await client.query(
    `INSERT INTO financial_postings (
       posting_id, source_event_id, posting_line_key, store_id, original_business_day,
       posting_business_day, currency_code, posting_type, category, signed_amount_minor,
       partition_sequence
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'SALE', 'SALES', $8, $9)`,
    [
      randomUUID(),
      event.eventId,
      POSTING_LINE_KEY,
      storeId,
      originalBusinessDay,
      postingBusinessDay,
      currencyCode,
      event.amountMinor,
      sequence,
    ],
  );

  await client.query(
    `INSERT INTO store_day_totals (
       generation_id, store_id, business_day, currency_code, sales_minor, net_sales_minor
     ) VALUES ($1, $2, $3, $4, $5, $5)
     ON CONFLICT (generation_id, store_id, business_day, currency_code)
     DO UPDATE SET
       sales_minor = store_day_totals.sales_minor + EXCLUDED.sales_minor,
       net_sales_minor = store_day_totals.net_sales_minor + EXCLUDED.net_sales_minor`,
    [generationId, storeId, postingBusinessDay, currencyCode, event.amountMinor],
  );

  return postingBusinessDay;
}

async function nextPartitionSequence(client: PoolClient, storeId: string): Promise<string> {
  const result = await client.query<{ last_committed_sequence: string }>(
    `INSERT INTO projection_partition_offsets (projection_name, partition_key, last_committed_sequence)
     VALUES ($1, $2, 1)
     ON CONFLICT (projection_name, partition_key)
     DO UPDATE SET last_committed_sequence = projection_partition_offsets.last_committed_sequence + 1
     RETURNING last_committed_sequence::text AS last_committed_sequence`,
    [PROJECTION_NAME, storeId],
  );
  const row = result.rows[0];

  if (row === undefined) {
    throw new AppError('INTERNAL_ERROR', 'Could not allocate a posting sequence');
  }

  return row.last_committed_sequence;
}

/**
 * Return the active store-day projection generation, creating the first one on demand.
 *
 * The advisory lock serializes first use across API replicas and workers; without it two
 * transactions could each insert a generation and one active pointer would leak.
 */
async function ensureActiveGeneration(client: PoolClient): Promise<string> {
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

function saleFacts(event: ClaimedEvent): SaleFacts {
  try {
    return parseSaleFacts(event.payload, event.amountMinor);
  } catch (error) {
    if (error instanceof AppError) {
      throw new PermanentProcessingFailure(error.code, error.message);
    }

    throw error;
  }
}
