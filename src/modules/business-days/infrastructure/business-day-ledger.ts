import { randomUUID } from 'node:crypto';

import type { PoolClient } from 'pg';

import { AppError } from '../../../shared/errors/app-error.js';
import { businessDayWindow, shiftBusinessDay } from '../../../shared/time/business-day.js';
import { loadStoreClock, type StoreClock } from '../../stores/infrastructure/store-clock.js';
import {
  acceptsNewPostings,
  assertBusinessDayTransition,
  closeSnapshotHash,
  serialiseTotals,
  summarisePostings,
  type BusinessDayCloseSnapshot,
  type BusinessDayStatus,
  type PostingAmountRow,
  type PostingCategory,
  type SerialisedBusinessDayTotals,
} from '../domain/business-day-status.js';

/**
 * SQL for the business-day lifecycle and the posting-day decision (T021).
 *
 * Lock order, identical for every transaction that posts or closes (`CONVENTIONS.md` §7):
 *
 *   1. `projection_partition_offsets` row for `(STORE_DAY_TOTALS, store)`: the per-store ledger
 *      lock. Every posting already updates that row, so it is the store's existing serialisation
 *      point and taking it first removes any chance of a lock cycle.
 *   2. `business_days` rows, in ascending `(store_id, business_day)` order. The order within a
 *      transaction is defensive; step 1 already serialises transactions for one store.
 *   3. `sale_aggregates`, then `sale_line_aggregates` in ascending line id (corrections only).
 *
 * `business_days` is created lazily by the first posting or close that needs it, so a store that
 * has never traded cannot block anything.
 */

export const STORE_DAY_TOTALS_PROJECTION = 'STORE_DAY_TOTALS';

/** A late event cannot need more than 48 hours; the bound only stops a pathological loop. */
const MAX_LOOKAHEAD_DAYS = 3_660;

export interface BusinessDayRow {
  readonly status: BusinessDayStatus;
  readonly startsAt: Date;
  readonly closesAt: Date;
}

/**
 * A close found a batch the store delivered before the cutoff that is still unprocessed.
 *
 * The close refuses to seal over it (ADR-022): sealing would push the batch's events into the next
 * open day as adjustments even though they belong to the day being closed. `close` reacts by
 * draining the backlog again before retrying; a caller that seals directly gets this error.
 */
export class BacklogNotDrainedError extends AppError {
  readonly pendingBatchCount: number;

  constructor(storeId: string, businessDay: string, pendingBatchCount: number) {
    super(
      'BUSINESS_RULE_VIOLATION',
      `Store ${storeId} still has ${pendingBatchCount} batch(es) received before the ${businessDay} cutoff; the backlog must be processed before the day can close`,
    );
    this.name = 'BacklogNotDrainedError';
    this.pendingBatchCount = pendingBatchCount;
  }
}

export interface PostingDay {
  /** Business day that receives the financial effect. */
  readonly businessDay: string;
  /** True when the original day was already closed and the effect became an adjustment. */
  readonly isAdjustment: boolean;
}

/**
 * Take the per-store ledger lock.
 *
 * Must be the first statement of any transaction that appends a posting or closes a day. The row is
 * created with sequence 0 the first time a store posts, so `nextPartitionSequence` can then be a
 * plain increment.
 */
export async function lockStoreLedger(client: PoolClient, storeId: string): Promise<void> {
  await client.query(
    `INSERT INTO projection_partition_offsets (
       projection_name, partition_key, last_committed_sequence
     ) VALUES ($1, $2, 0)
     ON CONFLICT DO NOTHING`,
    [STORE_DAY_TOTALS_PROJECTION, storeId],
  );
  await client.query(
    `SELECT 1
       FROM projection_partition_offsets
      WHERE projection_name = $1 AND partition_key = $2
        FOR UPDATE`,
    [STORE_DAY_TOTALS_PROJECTION, storeId],
  );
}

/**
 * Insert the store-day row if it is missing and lock it.
 *
 * The returned status is read under the row lock, so it cannot change before the caller commits.
 * The window comes from the pure calendar, using the store's own zone and cutoff.
 */
export async function ensureAndLockBusinessDay(
  client: PoolClient,
  storeId: string,
  businessDay: string,
  store: StoreClock,
): Promise<BusinessDayRow> {
  const window = businessDayWindow(businessDay, store.timezone, store.business_day_cutoff);

  await client.query(
    `INSERT INTO business_days (store_id, business_day, starts_at, closes_at, status)
     VALUES ($1, $2, $3, $4, 'OPEN')
     ON CONFLICT DO NOTHING`,
    [storeId, businessDay, window.startsAt, window.endsAt],
  );

  const result = await client.query<{ status: BusinessDayStatus }>(
    `SELECT status
       FROM business_days
      WHERE store_id = $1 AND business_day = $2
        FOR UPDATE`,
    [storeId, businessDay],
  );
  const row = result.rows[0];

  if (row === undefined) {
    throw new AppError(
      'INTERNAL_ERROR',
      `Business day ${businessDay} could not be created for store ${storeId}`,
    );
  }

  return { status: row.status, startsAt: window.startsAt, closesAt: window.endsAt };
}

/**
 * Decide which business day receives an effect that belongs to `originalBusinessDay`.
 *
 * An open original day receives the effect directly. A closed one sends it to the first day after
 * it that is not closed, where it becomes an adjustment referencing the original day. Walking
 * forward also covers a backlog of several already-closed days.
 *
 * The caller must already hold the store ledger lock; each visited day is locked as it is read.
 */
export async function resolvePostingDay(
  client: PoolClient,
  input: {
    readonly storeId: string;
    readonly originalBusinessDay: string;
    readonly store: StoreClock;
  },
): Promise<PostingDay> {
  const original = await ensureAndLockBusinessDay(
    client,
    input.storeId,
    input.originalBusinessDay,
    input.store,
  );

  if (acceptsNewPostings(original.status)) {
    return { businessDay: input.originalBusinessDay, isAdjustment: false };
  }

  let candidate = shiftBusinessDay(input.originalBusinessDay, 1);

  for (let hop = 0; hop < MAX_LOOKAHEAD_DAYS; hop += 1) {
    const day = await ensureAndLockBusinessDay(client, input.storeId, candidate, input.store);

    if (acceptsNewPostings(day.status)) {
      return { businessDay: candidate, isAdjustment: true };
    }

    candidate = shiftBusinessDay(candidate, 1);
  }

  throw new AppError(
    'BUSINESS_RULE_VIOLATION',
    `No open business day found after ${input.originalBusinessDay} for store ${input.storeId}`,
  );
}

export interface CloseBusinessDayInput {
  readonly storeId: string;
  readonly businessDay: string;
  /** Close instant; also the accepted-batch watermark. Defaults to the wall clock. */
  readonly now?: Date;
}

export interface CloseBusinessDayResult {
  readonly storeId: string;
  readonly businessDay: string;
  readonly closeId: string;
  readonly totalsSha256: string;
  /** True when the day was already CLOSED and the existing record was returned unchanged. */
  readonly alreadyClosed: boolean;
  readonly unresolvedDependencyCount: number;
  readonly undrainedBatchCount: number;
  readonly totals: readonly SerialisedBusinessDayTotals[];
  readonly closedAt: Date;
}

interface CloseRecordRow {
  readonly close_id: string;
  readonly totals_sha256: string;
  readonly totals_snapshot: BusinessDayCloseSnapshot;
  readonly closed_at: Date;
}

/**
 * Close one store-day inside the caller's transaction.
 *
 * Everything happens in one transaction: lock the store ledger and the day row, move
 * `OPEN -> CLOSING`, snapshot the totals from `financial_postings`, write the immutable close
 * record, then move `CLOSING -> CLOSED`. `CLOSING` is therefore never committed: a crash or a
 * rollback leaves the day `OPEN` with no close record, and the whole operation is safely
 * retryable. That is deliberate — a durably `CLOSING` day would need a recovery protocol to avoid
 * a permanently stuck day, and nothing in the requirements needs one.
 *
 * Repeating a close is a read: a day that is already `CLOSED` returns its stored record and writes
 * nothing.
 */
export async function closeBusinessDayInTransaction(
  client: PoolClient,
  input: CloseBusinessDayInput,
): Promise<CloseBusinessDayResult> {
  await lockStoreLedger(client, input.storeId);

  const store = await loadStoreClock(client, input.storeId);
  const day = await ensureAndLockBusinessDay(client, input.storeId, input.businessDay, store);

  const existing = await findCloseRecord(client, input.storeId, input.businessDay);

  if (day.status === 'CLOSED') {
    if (existing === undefined) {
      throw new AppError(
        'INTERNAL_ERROR',
        `Business day ${input.businessDay} for store ${input.storeId} is CLOSED without a close record`,
      );
    }

    return {
      storeId: input.storeId,
      businessDay: input.businessDay,
      closeId: existing.close_id,
      totalsSha256: existing.totals_sha256,
      alreadyClosed: true,
      unresolvedDependencyCount: existing.totals_snapshot.unresolvedDependencies.count,
      undrainedBatchCount: existing.totals_snapshot.undrainedBatches,
      totals: existing.totals_snapshot.totals,
      closedAt: existing.closed_at,
    };
  }

  assertBusinessDayTransition(day.status, 'CLOSING');

  // Only a drained day seals (ADR-022). The caller drains first; this check is the backstop for a
  // batch accepted while the drain was finishing, and reading it here keeps the snapshot honest.
  const undrainedBatches = await undrainedBatchCount(client, input.storeId, day.closesAt);

  if (undrainedBatches > 0) {
    throw new BacklogNotDrainedError(input.storeId, input.businessDay, undrainedBatches);
  }

  await client.query(
    `UPDATE business_days SET status = 'CLOSING' WHERE store_id = $1 AND business_day = $2`,
    [input.storeId, input.businessDay],
  );

  const totals = summarisePostings(
    await postingsForPostingDay(client, input.storeId, input.businessDay),
  );
  const unresolved = await unresolvedDependencies(
    client,
    input.storeId,
    day.startsAt,
    day.closesAt,
  );
  const snapshot: BusinessDayCloseSnapshot = {
    storeId: input.storeId,
    businessDay: input.businessDay,
    timezone: store.timezone,
    businessDayCutoff: store.business_day_cutoff,
    startsAt: day.startsAt.toISOString(),
    closesAt: day.closesAt.toISOString(),
    totals: serialiseTotals(totals),
    unresolvedDependencies: unresolved,
    undrainedBatches,
  };
  const totalsSha256 = closeSnapshotHash(snapshot);
  const closeId = randomUUID();
  const closedAt = input.now ?? new Date();

  await client.query(
    `INSERT INTO business_day_close_records (
       close_id, store_id, business_day, closed_at, totals_snapshot, totals_sha256,
       accepted_batch_watermark
     ) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $4)`,
    [closeId, input.storeId, input.businessDay, closedAt, JSON.stringify(snapshot), totalsSha256],
  );

  assertBusinessDayTransition('CLOSING', 'CLOSED');

  await client.query(
    `UPDATE business_days
        SET status = 'CLOSED',
            closed_at = $3,
            close_hash = $4,
            unresolved_dependency_count = $5
      WHERE store_id = $1 AND business_day = $2`,
    [input.storeId, input.businessDay, closedAt, totalsSha256, unresolved.count],
  );

  return {
    storeId: input.storeId,
    businessDay: input.businessDay,
    closeId,
    totalsSha256,
    alreadyClosed: false,
    unresolvedDependencyCount: unresolved.count,
    undrainedBatchCount: undrainedBatches,
    totals: snapshot.totals,
    closedAt,
  };
}

export interface DueBusinessDay {
  readonly storeId: string;
  readonly businessDay: string;
}

/**
 * Open days whose window has ended, oldest first.
 *
 * Only days that already have a row are listed: a store that never posted has nothing to close and
 * no row to schedule. A day is created by its first posting or by an explicit close request.
 */
export async function listDueBusinessDays(
  client: PoolClient,
  now: Date,
  limit: number,
): Promise<DueBusinessDay[]> {
  const result = await client.query<{ store_id: string; business_day: string }>(
    `SELECT store_id, business_day::text AS business_day
       FROM business_days
      WHERE status = 'OPEN' AND closes_at <= $1
      ORDER BY closes_at, store_id, business_day
      LIMIT $2`,
    [now, limit],
  );

  return result.rows.map((row) => ({ storeId: row.store_id, businessDay: row.business_day }));
}

async function postingsForPostingDay(
  client: PoolClient,
  storeId: string,
  businessDay: string,
): Promise<PostingAmountRow[]> {
  const result = await client.query<{
    currency_code: string;
    category: PostingCategory;
    signed_amount_minor: string;
  }>(
    `SELECT currency_code, category, sum(signed_amount_minor)::text AS signed_amount_minor
       FROM financial_postings
      WHERE store_id = $1 AND posting_business_day = $2
      GROUP BY currency_code, category
      ORDER BY currency_code, category`,
    [storeId, businessDay],
  );

  return result.rows.map((row) => ({
    currencyCode: row.currency_code,
    category: row.category,
    signedAmountMinor: BigInt(row.signed_amount_minor),
  }));
}

async function unresolvedDependencies(
  client: PoolClient,
  storeId: string,
  startsAt: Date,
  closesAt: Date,
): Promise<{ count: number; eventIds: string[] }> {
  const result = await client.query<{ count: number; event_ids: string[] }>(
    `SELECT count(*)::int AS count,
            coalesce(
              array_agg(dependency.dependent_event_id::text ORDER BY event.occurred_at, dependency.dependent_event_id),
              '{}'::text[]
            ) AS event_ids
       FROM event_dependencies AS dependency
       JOIN pos_events AS event ON event.event_id = dependency.dependent_event_id
      WHERE dependency.status = 'UNRESOLVED'
        AND event.store_id = $1
        AND event.occurred_at >= $2
        AND event.occurred_at < $3`,
    [storeId, startsAt, closesAt],
  );
  const row = result.rows[0];

  return { count: row?.count ?? 0, eventIds: row?.event_ids ?? [] };
}

async function undrainedBatchCount(
  client: PoolClient,
  storeId: string,
  closesAt: Date,
): Promise<number> {
  const result = await client.query<{ count: number }>(
    `SELECT count(*)::int AS count
       FROM ingestion_batches
      WHERE store_id = $1
        AND received_at < $2
        AND status IN ('ACCEPTED', 'FAILED_RETRYABLE', 'PROCESSING')`,
    [storeId, closesAt],
  );

  return result.rows[0]?.count ?? 0;
}

async function findCloseRecord(
  client: PoolClient,
  storeId: string,
  businessDay: string,
): Promise<CloseRecordRow | undefined> {
  const result = await client.query<CloseRecordRow>(
    `SELECT close_id, totals_sha256, totals_snapshot, closed_at
       FROM business_day_close_records
      WHERE store_id = $1 AND business_day = $2`,
    [storeId, businessDay],
  );

  return result.rows[0];
}
