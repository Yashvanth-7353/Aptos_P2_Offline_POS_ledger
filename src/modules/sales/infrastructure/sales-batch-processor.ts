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
import {
  parseReturnFacts,
  parseVoidFacts,
  type ReturnFacts,
} from '../domain/return-void-payload.js';
import { appendPosting, applyProjection, loadStore, type StoreClock } from './sales-ledger.js';

/**
 * Sales, returns and voids for the batch worker (`STACK.md` §5.3, §5.4).
 *
 * Sales are posted first, then returns and voids are settled in event order. A return or void whose
 * sale has not been posted is parked with an `event_dependencies` row and becomes
 * `PENDING_DEPENDENCY`; when the sale is posted, its unresolved dependants are settled in the same
 * transaction, in occurrence order, so a void-before-sale leaves sale and reversal both visible and
 * a net of zero.
 *
 * Over-returns, duplicate voids and voids after a partial return never produce a posting: the event
 * is rejected or quarantined and stays visible in `v_operational_exceptions`.
 */

const SALE_LINE_KEY = 'SALE';
const RETURN_LINE_KEY = 'RETURN';
const VOID_LINE_KEY = 'VOID';

interface SaleAggregateRow {
  readonly sale_event_id: string;
  readonly sale_reference: string;
  readonly store_id: string;
  readonly currency_code: string;
  readonly original_business_day: string;
  readonly sale_amount_minor: string;
  readonly returned_amount_minor: string;
  readonly is_voided: boolean;
  readonly status: string;
}

interface LineRow {
  readonly sale_line_id: string;
  readonly sold_quantity: string;
  readonly sold_amount_minor: string;
  readonly returned_quantity: string;
  readonly returned_amount_minor: string;
}

interface DependencyRow {
  readonly dependent_event_id: string;
  readonly dependency_type: string;
  readonly event_type: string;
  readonly reference_event_id: string | null;
  readonly amount_minor: string | null;
  readonly currency_code: string | null;
  readonly payload: unknown;
  readonly occurred_at: Date;
  readonly batch_id: string;
}

export class SalesBatchProcessor implements BatchProcessor {
  async process(batch: ClaimedBatch, client: PoolClient): Promise<BatchProcessingResult> {
    const store = await loadStore(client, batch.storeId);
    const eventUpdates: EventStateUpdate[] = [];

    // Phase 1: sales, and any parked dependants that were waiting for them.
    for (const event of batch.events) {
      if (event.eventType !== 'sale') {
        continue;
      }

      const postingBusinessDay = await postSale(client, batch, event, store);
      eventUpdates.push({ eventId: event.eventId, status: 'APPLIED', postingBusinessDay });
      await resolveDependants(client, batch.storeId, event.eventId);
    }

    // Phase 2: returns and voids, in the batch's own order. Sales in this batch already exist.
    for (const event of batch.events) {
      if (event.eventType === 'return') {
        eventUpdates.push(await handleReturn(client, event, batch.storeId));
      } else if (event.eventType === 'void') {
        eventUpdates.push(await handleVoid(client, event, batch.storeId));
      }
    }

    return { eventUpdates };
  }
}

async function postSale(
  client: PoolClient,
  batch: ClaimedBatch,
  event: ClaimedEvent,
  store: StoreClock,
): Promise<string> {
  const facts = saleFacts(event);
  const currencyCode = requiredCurrency(event);
  const originalBusinessDay = businessDayOf(
    new Date(event.occurredAt),
    store.timezone,
    store.business_day_cutoff,
  );

  const existing = await findSaleAggregate(client, event.eventId);

  if (existing !== undefined) {
    assertSameSale(existing, facts, batch.storeId);
    return ensureSalePosting(client, event, existing);
  }

  const inserted = await client.query<SaleAggregateRow>(
    `INSERT INTO sale_aggregates (
       sale_event_id, sale_reference, store_id, currency_code, original_business_day,
       sale_amount_minor, status
     ) VALUES ($1, $2, $3, $4, $5, $6, 'OPEN')
     ON CONFLICT DO NOTHING
     RETURNING sale_event_id, sale_reference, store_id, currency_code,
               original_business_day::text AS original_business_day,
               sale_amount_minor::text AS sale_amount_minor,
               returned_amount_minor::text AS returned_amount_minor, is_voided, status`,
    [
      event.eventId,
      facts.saleReference,
      batch.storeId,
      currencyCode,
      originalBusinessDay,
      requiredAmount(event),
    ],
  );

  const aggregate = inserted.rows[0];

  if (aggregate === undefined) {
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

  return ensureSalePosting(client, event, aggregate);
}

async function ensureSalePosting(
  client: PoolClient,
  event: ClaimedEvent,
  sale: SaleAggregateRow,
): Promise<string> {
  const existing = await postingDay(client, event.eventId, SALE_LINE_KEY, 'SALE');

  if (existing !== undefined) {
    return existing;
  }

  const postingBusinessDay = sale.original_business_day;

  await appendPosting(client, {
    sourceEventId: event.eventId,
    postingLineKey: SALE_LINE_KEY,
    postingType: 'SALE',
    category: 'SALES',
    signedAmountMinor: sale.sale_amount_minor,
    storeId: sale.store_id,
    originalBusinessDay: sale.original_business_day,
    postingBusinessDay,
    currencyCode: sale.currency_code,
  });

  await applyProjection(client, {
    storeId: sale.store_id,
    businessDay: postingBusinessDay,
    currencyCode: sale.currency_code,
    category: 'SALES',
    magnitudeMinor: sale.sale_amount_minor,
  });

  return postingBusinessDay;
}

async function handleReturn(
  client: PoolClient,
  event: ClaimedEvent,
  storeId: string,
): Promise<EventStateUpdate> {
  const facts = returnFacts(event);
  const existing = await postingDay(client, event.eventId, RETURN_LINE_KEY, 'RETURN');

  if (existing !== undefined) {
    return { eventId: event.eventId, status: 'APPLIED', postingBusinessDay: existing };
  }

  const sale = await lockSale(client, facts.saleEventId);

  if (sale === undefined) {
    await park(client, event, 'RETURN_REQUIRES_SALE', facts.saleEventId);
    return {
      eventId: event.eventId,
      status: 'PENDING_DEPENDENCY',
      reasonCode: 'SALE_NOT_POSTED',
    };
  }

  return settleReturn(client, event, facts, sale, storeId);
}

async function settleReturn(
  client: PoolClient,
  event: ClaimedEvent,
  facts: ReturnFacts,
  sale: SaleAggregateRow,
  storeId: string,
): Promise<EventStateUpdate> {
  const rejection = validateSaleForCorrection(sale, storeId, requiredCurrency(event));

  if (rejection !== undefined) {
    return rejected(event.eventId, rejection);
  }

  const lines = await lockLines(
    client,
    sale.sale_event_id,
    facts.lines.map((line) => line.saleLineId),
  );
  const byId = new Map(lines.map((line) => [line.sale_line_id, line]));

  for (const line of facts.lines) {
    const stored = byId.get(line.saleLineId);

    if (stored === undefined) {
      return rejected(event.eventId, 'UNKNOWN_SALE_LINE');
    }

    const overQuantity =
      BigInt(stored.returned_quantity) + BigInt(line.quantity) > BigInt(stored.sold_quantity);
    const overAmount =
      BigInt(stored.returned_amount_minor) + BigInt(line.amountMinor) >
      BigInt(stored.sold_amount_minor);

    if (overQuantity || overAmount) {
      return rejected(event.eventId, 'OVER_RETURN');
    }
  }

  const returnedTotal = BigInt(sale.returned_amount_minor) + BigInt(facts.amountMinor);

  if (returnedTotal > BigInt(sale.sale_amount_minor)) {
    return rejected(event.eventId, 'OVER_RETURN');
  }

  const postingBusinessDay = sale.original_business_day;

  await appendPosting(client, {
    sourceEventId: event.eventId,
    postingLineKey: RETURN_LINE_KEY,
    postingType: 'RETURN',
    category: 'RETURNS',
    signedAmountMinor: `-${facts.amountMinor}`,
    storeId: sale.store_id,
    originalBusinessDay: sale.original_business_day,
    postingBusinessDay,
    currencyCode: sale.currency_code,
  });

  for (const line of facts.lines) {
    await client.query(
      `UPDATE sale_line_aggregates
          SET returned_quantity = returned_quantity + $3,
              returned_amount_minor = returned_amount_minor + $4
        WHERE sale_event_id = $1 AND sale_line_id = $2`,
      [sale.sale_event_id, line.saleLineId, line.quantity, line.amountMinor],
    );
  }

  await client.query(
    `UPDATE sale_aggregates
        SET returned_amount_minor = returned_amount_minor + $2,
            status = CASE
              WHEN returned_amount_minor + $2 = sale_amount_minor THEN 'FULLY_RETURNED'
              ELSE 'PARTIALLY_RETURNED'
            END,
            version = version + 1
      WHERE sale_event_id = $1`,
    [sale.sale_event_id, facts.amountMinor],
  );

  await applyProjection(client, {
    storeId: sale.store_id,
    businessDay: postingBusinessDay,
    currencyCode: sale.currency_code,
    category: 'RETURNS',
    magnitudeMinor: facts.amountMinor,
  });

  await markDependencyResolved(client, event.eventId, facts.saleEventId);

  return { eventId: event.eventId, status: 'APPLIED', postingBusinessDay };
}

async function handleVoid(
  client: PoolClient,
  event: ClaimedEvent,
  storeId: string,
): Promise<EventStateUpdate> {
  const facts = voidFacts(event);
  const existing = await postingDay(client, event.eventId, VOID_LINE_KEY, 'VOID_REVERSAL');

  if (existing !== undefined) {
    return { eventId: event.eventId, status: 'APPLIED', postingBusinessDay: existing };
  }

  const sale = await lockSale(client, facts.saleEventId);

  if (sale === undefined) {
    await park(client, event, 'VOID_REQUIRES_SALE', facts.saleEventId);
    return {
      eventId: event.eventId,
      status: 'PENDING_DEPENDENCY',
      reasonCode: 'SALE_NOT_POSTED',
    };
  }

  return settleVoid(client, event, facts.saleEventId, sale, storeId);
}

async function settleVoid(
  client: PoolClient,
  event: ClaimedEvent,
  saleEventId: string,
  sale: SaleAggregateRow,
  storeId: string,
): Promise<EventStateUpdate> {
  const rejection = validateSaleForCorrection(sale, storeId, requiredCurrency(event));

  if (rejection !== undefined) {
    return rejected(event.eventId, rejection);
  }

  if (sale.is_voided) {
    return rejected(event.eventId, 'ALREADY_VOIDED');
  }

  if (BigInt(sale.returned_amount_minor) > 0n) {
    // A void after a partial return needs a residual-reversal policy that Aptos does not specify;
    // quarantine it instead of guessing (STACK.md §5.3).
    return {
      eventId: event.eventId,
      status: 'QUARANTINED',
      reasonCode: 'SALE_PARTIALLY_RETURNED',
    };
  }

  const reversalMinor = BigInt(sale.sale_amount_minor) - BigInt(sale.returned_amount_minor);
  const postingBusinessDay = sale.original_business_day;

  await appendPosting(client, {
    sourceEventId: event.eventId,
    postingLineKey: VOID_LINE_KEY,
    postingType: 'VOID_REVERSAL',
    category: 'VOIDS',
    signedAmountMinor: `-${reversalMinor.toString()}`,
    storeId: sale.store_id,
    originalBusinessDay: sale.original_business_day,
    postingBusinessDay,
    currencyCode: sale.currency_code,
  });

  await client.query(
    `UPDATE sale_aggregates
        SET is_voided = TRUE, status = 'VOIDED', version = version + 1
      WHERE sale_event_id = $1`,
    [sale.sale_event_id],
  );

  await applyProjection(client, {
    storeId: sale.store_id,
    businessDay: postingBusinessDay,
    currencyCode: sale.currency_code,
    category: 'VOIDS',
    magnitudeMinor: reversalMinor.toString(),
  });

  await markDependencyResolved(client, event.eventId, saleEventId);

  return { eventId: event.eventId, status: 'APPLIED', postingBusinessDay };
}

/**
 * Settle every unresolved dependence on a sale that was just posted.
 *
 * Ordering is `(occurred_at, event_id)`, so the outcome does not depend on which worker or batch
 * originally parked the events.
 */
async function resolveDependants(
  client: PoolClient,
  storeId: string,
  saleEventId: string,
): Promise<void> {
  const result = await client.query<DependencyRow>(
    `SELECT dependency.dependent_event_id, dependency.dependency_type,
            event.event_type, event.reference_event_id,
            event.amount_minor::text AS amount_minor, event.currency_code,
            event.payload, event.occurred_at, event.batch_id
       FROM event_dependencies AS dependency
       JOIN pos_events AS event ON event.event_id = dependency.dependent_event_id
      WHERE dependency.prerequisite_event_id = $1 AND dependency.status = 'UNRESOLVED'
      ORDER BY event.occurred_at, dependency.dependent_event_id
        FOR UPDATE OF dependency`,
    [saleEventId],
  );

  for (const row of result.rows) {
    const event = claimedEventFrom(row);
    const sale = await lockSale(client, saleEventId);

    if (sale === undefined) {
      return;
    }

    let outcome: EventStateUpdate;

    try {
      if (row.event_type === 'return') {
        outcome = await settleReturn(client, event, returnFacts(event), sale, storeId);
      } else if (row.event_type === 'void') {
        outcome = await settleVoid(client, event, saleEventId, sale, storeId);
      } else {
        outcome = rejected(event.eventId, 'REFERENCE_NOT_A_SALE');
      }
    } catch (error) {
      if (!(error instanceof AppError)) {
        throw error;
      }

      outcome = {
        eventId: event.eventId,
        status: 'QUARANTINED',
        reasonCode: error.code,
      };
    }

    await settleDependent(client, row, outcome);
  }
}

async function settleDependent(
  client: PoolClient,
  row: DependencyRow,
  outcome: EventStateUpdate,
): Promise<void> {
  const dependencyStatus =
    outcome.status === 'APPLIED'
      ? 'RESOLVED'
      : outcome.status === 'REJECTED' || outcome.status === 'QUARANTINED'
        ? 'REJECTED'
        : 'UNRESOLVED';

  await client.query(
    `UPDATE event_dependencies
        SET status = $3,
            resolved_at = CASE WHEN $3 = 'UNRESOLVED' THEN NULL ELSE clock_timestamp() END
      WHERE dependent_event_id = $1 AND prerequisite_event_id = $2`,
    [row.dependent_event_id, row.reference_event_id, dependencyStatus],
  );

  await client.query(
    `UPDATE event_processing_state
        SET status = $2,
            reason_code = $3,
            posting_business_day = $4,
            attempts = attempts + 1,
            updated_at = clock_timestamp(),
            processed_at = CASE
              WHEN $2 IN ('APPLIED', 'REJECTED', 'QUARANTINED') THEN clock_timestamp()
              ELSE processed_at
            END
      WHERE event_id = $1`,
    [
      outcome.eventId,
      outcome.status,
      outcome.reasonCode ?? null,
      outcome.postingBusinessDay ?? null,
    ],
  );

  await completeBatchIfSettled(client, row.batch_id);
}

async function completeBatchIfSettled(client: PoolClient, batchId: string): Promise<void> {
  await client.query(
    `UPDATE ingestion_batches AS batch
        SET status = 'COMPLETED'
      WHERE batch.batch_id = $1
        AND batch.status = 'COMPLETED_WITH_PENDING'
        AND NOT EXISTS (
          SELECT 1
            FROM pos_events AS event
            JOIN event_processing_state AS state ON state.event_id = event.event_id
           WHERE event.batch_id = batch.batch_id
             AND state.status IN (
               'RECEIVED', 'PENDING_DEPENDENCY', 'PENDING_LEASE_RECONCILIATION', 'PROCESSING'
             )
        )`,
    [batchId],
  );
}

async function park(
  client: PoolClient,
  event: ClaimedEvent,
  dependencyType: 'RETURN_REQUIRES_SALE' | 'VOID_REQUIRES_SALE',
  saleEventId: string,
): Promise<void> {
  await client.query(
    `INSERT INTO event_dependencies (
       dependent_event_id, prerequisite_event_id, dependency_type, status
     ) VALUES ($1, $2, $3, 'UNRESOLVED')
     ON CONFLICT DO NOTHING`,
    [event.eventId, saleEventId, dependencyType],
  );
}

async function markDependencyResolved(
  client: PoolClient,
  dependentEventId: string,
  prerequisiteEventId: string,
): Promise<void> {
  await client.query(
    `UPDATE event_dependencies
        SET status = 'RESOLVED', resolved_at = clock_timestamp()
      WHERE dependent_event_id = $1 AND prerequisite_event_id = $2 AND status = 'UNRESOLVED'`,
    [dependentEventId, prerequisiteEventId],
  );
}

async function lockSale(
  client: PoolClient,
  saleEventId: string,
): Promise<SaleAggregateRow | undefined> {
  const result = await client.query<SaleAggregateRow>(
    `SELECT sale_event_id, sale_reference, store_id, currency_code,
            original_business_day::text AS original_business_day,
            sale_amount_minor::text AS sale_amount_minor,
            returned_amount_minor::text AS returned_amount_minor, is_voided, status
       FROM sale_aggregates
      WHERE sale_event_id = $1
        FOR UPDATE`,
    [saleEventId],
  );

  return result.rows[0];
}

async function findSaleAggregate(
  client: PoolClient,
  saleEventId: string,
): Promise<SaleAggregateRow | undefined> {
  const result = await client.query<SaleAggregateRow>(
    `SELECT sale_event_id, sale_reference, store_id, currency_code,
            original_business_day::text AS original_business_day,
            sale_amount_minor::text AS sale_amount_minor,
            returned_amount_minor::text AS returned_amount_minor, is_voided, status
       FROM sale_aggregates WHERE sale_event_id = $1`,
    [saleEventId],
  );

  return result.rows[0];
}

async function lockLines(
  client: PoolClient,
  saleEventId: string,
  saleLineIds: readonly string[],
): Promise<LineRow[]> {
  const result = await client.query<LineRow>(
    `SELECT sale_line_id, sold_quantity::text AS sold_quantity,
            sold_amount_minor::text AS sold_amount_minor,
            returned_quantity::text AS returned_quantity,
            returned_amount_minor::text AS returned_amount_minor
       FROM sale_line_aggregates
      WHERE sale_event_id = $1 AND sale_line_id = ANY($2::text[])
      ORDER BY sale_line_id
        FOR UPDATE`,
    [saleEventId, [...saleLineIds]],
  );

  return result.rows;
}

async function postingDay(
  client: PoolClient,
  sourceEventId: string,
  lineKey: string,
  postingType: string,
): Promise<string | undefined> {
  const result = await client.query<{ posting_business_day: string }>(
    `SELECT posting_business_day::text AS posting_business_day
       FROM financial_postings
      WHERE source_event_id = $1 AND posting_line_key = $2 AND posting_type = $3`,
    [sourceEventId, lineKey, postingType],
  );

  return result.rows[0]?.posting_business_day;
}

function validateSaleForCorrection(
  sale: SaleAggregateRow,
  storeId: string,
  currencyCode: string,
): string | undefined {
  if (sale.store_id !== storeId) {
    return 'SALE_NOT_IN_STORE';
  }

  if (sale.currency_code !== currencyCode) {
    return 'CURRENCY_MISMATCH';
  }

  return undefined;
}

function rejected(eventId: string, reasonCode: string): EventStateUpdate {
  return { eventId, status: 'REJECTED', reasonCode };
}

function saleFacts(event: ClaimedEvent): SaleFacts {
  try {
    return parseSaleFacts(event.payload, event.amountMinor);
  } catch (error) {
    throw asPermanent(error);
  }
}

function returnFacts(event: ClaimedEvent): ReturnFacts {
  return parseReturnFacts(event.payload, event.referenceEventId, event.amountMinor);
}

function voidFacts(event: ClaimedEvent) {
  return parseVoidFacts(event.payload, event.referenceEventId);
}

function asPermanent(error: unknown): Error {
  return error instanceof AppError
    ? new PermanentProcessingFailure(error.code, error.message)
    : error instanceof Error
      ? error
      : new Error('Unknown sale validation failure');
}

function requiredCurrency(event: ClaimedEvent): string {
  if (event.currencyCode === null) {
    throw new PermanentProcessingFailure(
      'BUSINESS_RULE_VIOLATION',
      'A sale correction must carry a currency',
    );
  }

  return event.currencyCode;
}

function requiredAmount(event: ClaimedEvent): string {
  if (event.amountMinor === null) {
    throw new PermanentProcessingFailure(
      'BUSINESS_RULE_VIOLATION',
      'A sale event must carry an amount',
    );
  }

  return event.amountMinor;
}

function assertSameSale(existing: SaleAggregateRow, facts: SaleFacts, storeId: string): void {
  if (existing.store_id !== storeId || existing.sale_reference !== facts.saleReference) {
    throw new PermanentProcessingFailure(
      'EVENT_ID_PAYLOAD_CONFLICT',
      'The stored sale aggregate does not match the event',
    );
  }
}

function claimedEventFrom(row: DependencyRow): ClaimedEvent {
  return {
    eventId: row.dependent_event_id,
    eventType: row.event_type,
    occurredAt: row.occurred_at.toISOString(),
    currencyCode: row.currency_code,
    amountMinor: row.amount_minor,
    referenceEventId: row.reference_event_id,
    customerId: null,
    giftCardId: null,
    payload: row.payload,
  };
}
