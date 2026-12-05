import type { PoolClient } from 'pg';

import type { Database } from '../../../shared/db/database.js';
import { AppError } from '../../../shared/errors/app-error.js';
import { STORE_DAY_TOTALS_PROJECTION } from '../../business-days/infrastructure/business-day-ledger.js';
import type { BusinessDayStatus } from '../../business-days/domain/business-day-status.js';
import {
  EVENT_TYPE_BY_REASON,
  REASON_BY_EVENT_TYPE,
  type AdjustmentsQuery,
  type DailyTotalsQuery,
} from '../domain/reporting-query.js';
import type {
  AdjustmentView,
  AdjustmentsView,
  CurrencyTotalsView,
  DailyTotalsView,
  ReportingRepository,
} from '../application/reporting-repository.js';

/**
 * PostgreSQL reporting reads (T022; `STACK.md` §6.4–§6.5, §7.3).
 *
 * Every method runs inside one read-only `REPEATABLE READ` snapshot. That is what makes a report
 * trustworthy while batches are committing: the reader sees the projection as of one instant, never
 * half of a batch, and never a posting without its totals row (they commit together).
 *
 * Totals come from the active `store_day_totals` generation, not from summing postings, so a report
 * is answered by an indexed point lookup instead of a scan. The close snapshot remains the
 * authoritative sealed number; the adjustment list is read from immutable postings.
 */

const PROJECTION_NAME = STORE_DAY_TOTALS_PROJECTION;

interface StoreRow {
  readonly currency_code: string;
}

interface BusinessDayRow {
  readonly status: BusinessDayStatus;
  readonly closed_at: Date | null;
}

interface TotalsRow {
  readonly currency_code: string;
  readonly sales_minor: string;
  readonly returns_minor: string;
  readonly voids_minor: string;
  readonly adjustments_minor: string;
  readonly net_sales_minor: string;
}

interface AdjustmentRow {
  readonly posting_id: string;
  readonly source_event_id: string;
  readonly event_type: string;
  readonly original_business_day: string;
  readonly posting_business_day: string;
  readonly currency_code: string;
  readonly signed_amount_minor: string;
  readonly reference_posting_id: string | null;
  readonly partition_sequence: string;
}

interface SequenceRow {
  readonly sequence: string;
}

export class PostgresReportingRepository implements ReportingRepository {
  readonly #database: Database;

  constructor(database: Database) {
    this.#database = database;
  }

  getDailyTotals(query: DailyTotalsQuery): Promise<DailyTotalsView> {
    return this.#database.withReadSnapshot(async (client) => {
      const store = await this.#loadStore(client, query.storeId);
      const day = await this.#loadBusinessDay(client, query);
      const generationId = await this.#activeGeneration(client);
      const watermark = await this.#watermark(client, query.storeId);

      const rows =
        generationId === null
          ? []
          : await this.#totalsRows(client, generationId, query, store.currency_code);

      // A day may legitimately have no posting in a currency yet. Reporting a zeroed bucket for the
      // requested (or the store's) currency is clearer than an empty list, and it never mixes codes.
      const currencies: readonly CurrencyTotalsView[] =
        rows.length > 0
          ? rows.map(toCurrencyTotals)
          : [zeroTotals(query.currencyCode ?? store.currency_code)];

      return {
        storeId: query.storeId,
        businessDay: query.businessDay,
        status: day.status,
        closedAt: day.closed_at === null ? null : day.closed_at.toISOString(),
        projectionGeneration: generationId,
        watermark: { partitionSequence: watermark },
        currencies,
      };
    });
  }

  listAdjustments(query: AdjustmentsQuery): Promise<AdjustmentsView> {
    return this.#database.withReadSnapshot(async (client) => {
      await this.#loadStore(client, query.storeId);
      await this.#loadBusinessDay(client, query);
      const generationId = await this.#activeGeneration(client);
      const watermark = await this.#watermark(client, query.storeId);

      const conditions = [
        'p.store_id = $1',
        'p.posting_business_day = $2',
        "p.category = 'ADJUSTMENTS'",
      ];
      const values: unknown[] = [query.storeId, query.businessDay];

      if (query.currencyCode !== undefined) {
        values.push(query.currencyCode);
        conditions.push(`p.currency_code = $${values.length}`);
      }

      if (query.reason !== undefined) {
        values.push(EVENT_TYPE_BY_REASON[query.reason]);
        conditions.push(`e.event_type = $${values.length}`);
      }

      if (query.cursor !== undefined) {
        values.push(query.cursor.toString());
        conditions.push(`p.partition_sequence > $${values.length}::bigint`);
      }

      // One extra row tells us whether another page exists without a second query.
      values.push(query.limit + 1);

      const result = await client.query<AdjustmentRow>(
        `SELECT p.posting_id,
                p.source_event_id,
                e.event_type,
                p.original_business_day::text AS original_business_day,
                p.posting_business_day::text AS posting_business_day,
                p.currency_code,
                p.signed_amount_minor::text AS signed_amount_minor,
                p.reference_posting_id,
                p.partition_sequence::text AS partition_sequence
           FROM financial_postings p
           JOIN pos_events e ON e.event_id = p.source_event_id
          WHERE ${conditions.join(' AND ')}
          ORDER BY p.partition_sequence ASC
          LIMIT $${values.length}`,
        values,
      );

      const page = result.rows.slice(0, query.limit);
      const hasMore = result.rows.length > query.limit;

      return {
        storeId: query.storeId,
        businessDay: query.businessDay,
        projectionGeneration: generationId,
        watermark: { partitionSequence: watermark },
        adjustments: page.map((row) => toAdjustmentView(row, query.storeId)),
        nextCursor: hasMore ? (page.at(-1)?.partition_sequence ?? null) : null,
      };
    });
  }

  async #loadStore(client: PoolClient, storeId: string): Promise<StoreRow> {
    const result = await client.query<StoreRow>(
      'SELECT currency_code FROM stores WHERE store_id = $1',
      [storeId],
    );
    const store = result.rows[0];

    if (store === undefined) {
      throw new AppError('STORE_NOT_FOUND', `Store ${storeId} does not exist`);
    }

    return store;
  }

  async #loadBusinessDay(client: PoolClient, query: DailyTotalsQuery): Promise<BusinessDayRow> {
    const result = await client.query<BusinessDayRow>(
      'SELECT status, closed_at FROM business_days WHERE store_id = $1 AND business_day = $2',
      [query.storeId, query.businessDay],
    );
    const day = result.rows[0];

    if (day === undefined) {
      throw new AppError(
        'BUSINESS_DAY_NOT_FOUND',
        `Store ${query.storeId} has no business day ${query.businessDay}`,
      );
    }

    return day;
  }

  async #activeGeneration(client: PoolClient): Promise<string | null> {
    const result = await client.query<{ generation_id: string }>(
      'SELECT generation_id FROM active_projection_generation WHERE projection_name = $1',
      [PROJECTION_NAME],
    );

    return result.rows[0]?.generation_id ?? null;
  }

  async #watermark(client: PoolClient, storeId: string): Promise<string> {
    const result = await client.query<SequenceRow>(
      `SELECT last_committed_sequence::text AS sequence
         FROM projection_partition_offsets
        WHERE projection_name = $1 AND partition_key = $2`,
      [PROJECTION_NAME, storeId],
    );

    return result.rows[0]?.sequence ?? '0';
  }

  #totalsRows(
    client: PoolClient,
    generationId: string,
    query: DailyTotalsQuery,
    storeCurrency: string,
  ): Promise<TotalsRow[]> {
    const currencyCode = query.currencyCode ?? storeCurrency;
    const values: unknown[] = [generationId, query.storeId, query.businessDay];
    const currencyFilter = query.currencyCode === undefined ? '' : ' AND currency_code = $4';

    if (query.currencyCode !== undefined) {
      values.push(currencyCode);
    }

    return client
      .query<TotalsRow>(
        `SELECT currency_code,
                sales_minor::text AS sales_minor,
                returns_minor::text AS returns_minor,
                voids_minor::text AS voids_minor,
                adjustments_minor::text AS adjustments_minor,
                net_sales_minor::text AS net_sales_minor
           FROM store_day_totals
          WHERE generation_id = $1 AND store_id = $2 AND business_day = $3${currencyFilter}
          ORDER BY currency_code ASC`,
        values,
      )
      .then((result) => result.rows);
  }
}

function toCurrencyTotals(row: TotalsRow): CurrencyTotalsView {
  return {
    currencyCode: row.currency_code,
    salesMinor: row.sales_minor,
    returnsMinor: row.returns_minor,
    voidsMinor: row.voids_minor,
    adjustmentsMinor: row.adjustments_minor,
    netSalesMinor: row.net_sales_minor,
  };
}

function zeroTotals(currencyCode: string): CurrencyTotalsView {
  return {
    currencyCode,
    salesMinor: '0',
    returnsMinor: '0',
    voidsMinor: '0',
    adjustmentsMinor: '0',
    netSalesMinor: '0',
  };
}

function toAdjustmentView(row: AdjustmentRow, storeId: string): AdjustmentView {
  const reason = REASON_BY_EVENT_TYPE[row.event_type];

  if (reason === undefined) {
    throw new AppError(
      'INTERNAL_ERROR',
      `Adjustment posting ${row.posting_id} has no late-event reason for ${row.event_type}`,
    );
  }

  return {
    postingId: row.posting_id,
    sourceEventId: row.source_event_id,
    sourceEventType: row.event_type,
    reason,
    originalBusinessDay: row.original_business_day,
    postingBusinessDay: row.posting_business_day,
    currencyCode: row.currency_code,
    signedAmountMinor: row.signed_amount_minor,
    referencePostingId: row.reference_posting_id,
    partitionSequence: row.partition_sequence,
    links: {
      sourceEvent: `/api/v1/pos/events/${row.source_event_id}`,
      originalDayTotals: `/api/v1/stores/${encodeURIComponent(storeId)}/daily-totals?businessDay=${row.original_business_day}`,
    },
  };
}
