import { randomUUID } from 'node:crypto';

import type { PoolClient } from 'pg';

import type { Database } from '../../../shared/db/database.js';
import { AppError } from '../../../shared/errors/app-error.js';
import { STORE_DAY_TOTALS_PROJECTION } from '../../business-days/infrastructure/business-day-ledger.js';
import {
  hashStoreDayTotals,
  type CanonicalTotalsHash,
  type StoreDayTotalsRow,
} from '../domain/canonical-totals-hash.js';
import type {
  ProjectionBuildStatus,
  ProjectionGenerationStatus,
  ProjectionRebuildRepository,
  ProjectionRebuildResult,
} from '../application/projection-rebuild-repository.js';

/**
 * Safe shadow-generation rebuild of store-day totals (T027; `STACK.md` §5.4–§5.5).
 *
 * Three steps, each isolated:
 *
 * 1. insert a `BUILDING` generation;
 * 2. in one `REPEATABLE READ` transaction, aggregate the postings into that generation, check the
 *    store-day invariant, hash the canonical rows and mark it `READY`;
 * 3. in a short transaction that holds the projection's advisory lock and the active pointer,
 *    re-verify that the active rows still hash to their recorded hash, then switch the pointer.
 *
 * Steps 2 and 3 hash independently: the build hashes the rows it just produced, and publication
 * re-hashes the rows that are live. If either generation has been damaged, or the postings moved
 * while the build was running, the rebuilt hash no longer equals the active hash and nothing is
 * published. A mismatch marks the new generation `FAILED` and leaves the active generation and
 * its rows untouched.
 *
 * Readers resolve totals through `active_projection_generation`, so they see the old complete
 * generation until the switch commits and the new complete generation afterwards.
 */

const PROJECTION_NAME = STORE_DAY_TOTALS_PROJECTION;

interface TotalsDbRow {
  readonly store_id: string;
  readonly business_day: string;
  readonly currency_code: string;
  readonly sales_minor: string;
  readonly returns_minor: string;
  readonly voids_minor: string;
  readonly adjustments_minor: string;
  readonly net_sales_minor: string;
}

interface StatusRow {
  readonly generation_id: string;
  readonly status: ProjectionGenerationStatus;
  readonly content_sha256: string | null;
  readonly source_watermarks: Record<string, string>;
  readonly started_at: Date;
  readonly completed_at: Date | null;
  readonly row_count: number;
}

interface WatermarkRow {
  readonly store_id: string;
  readonly sequence: string;
}

export class PostgresProjectionRebuildRepository implements ProjectionRebuildRepository {
  readonly #database: Database;

  constructor(database: Database) {
    this.#database = database;
  }

  async rebuildStoreDayTotals(): Promise<ProjectionRebuildResult> {
    const generationId = randomUUID();

    await this.#database.pool.query(
      `INSERT INTO projection_generations (generation_id, projection_name, status)
       VALUES ($1, $2, 'BUILDING')`,
      [generationId, PROJECTION_NAME],
    );

    let built: { hash: CanonicalTotalsHash; watermarks: Record<string, string> };

    try {
      built = await this.#build(generationId);
    } catch (error) {
      await this.#markFailed(generationId);
      throw error;
    }

    const publication = await this.#database.withTransaction(async (client) => {
      // Serialise concurrent rebuilds of the same projection.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [PROJECTION_NAME]);

      const active = await client.query<{
        generation_id: string;
        content_sha256: string | null;
      }>(
        `SELECT a.generation_id, g.content_sha256
           FROM active_projection_generation a
           JOIN projection_generations g ON g.generation_id = a.generation_id
          WHERE a.projection_name = $1
          FOR UPDATE OF a`,
        [PROJECTION_NAME],
      );
      const current = active.rows[0];

      if (
        current !== undefined &&
        current.content_sha256 !== null &&
        current.content_sha256 !== built.hash.sha256
      ) {
        return { matched: false, previousContentSha256: current.content_sha256 };
      }

      // The active rows must still agree with their recorded hash, so a damaged generation is
      // replaced by one that provably matches the postings rather than being adopted silently.
      if (current !== undefined) {
        const hash = await this.#hashRows(client, current.generation_id);

        if (hash === null || hash.sha256 !== current.content_sha256) {
          return { matched: false, previousContentSha256: current.content_sha256 };
        }
      }

      if (current !== undefined) {
        await client.query(
          `UPDATE projection_generations
              SET status = 'RETIRED', completed_at = COALESCE(completed_at, now())
            WHERE generation_id = $1`,
          [current.generation_id],
        );
      }

      await client.query(
        `UPDATE projection_generations
            SET status = 'ACTIVE', completed_at = now()
          WHERE generation_id = $1`,
        [generationId],
      );
      await client.query(
        `INSERT INTO active_projection_generation (projection_name, generation_id)
         VALUES ($1, $2)
         ON CONFLICT (projection_name) DO UPDATE SET generation_id = EXCLUDED.generation_id`,
        [PROJECTION_NAME, generationId],
      );

      return {
        matched: true,
        previousContentSha256: current?.content_sha256 ?? null,
      };
    });

    if (!publication.matched) {
      await this.#markFailed(generationId);

      throw new AppError(
        'BUSINESS_RULE_VIOLATION',
        'The rebuilt projection does not match the active generation; it was not published',
        {
          details: {
            generationId,
            rebuiltSha256: built.hash.sha256,
            activeSha256: publication.previousContentSha256,
          },
        },
      );
    }

    return {
      generationId,
      status: 'ACTIVE',
      rowCount: built.hash.rowCount,
      contentSha256: built.hash.sha256,
      previousContentSha256: publication.previousContentSha256,
      sourceWatermarks: built.watermarks,
      publishedAt: new Date().toISOString(),
    };
  }

  async getBuildStatus(): Promise<ProjectionBuildStatus> {
    const [active, latest] = await Promise.all([
      this.#database.pool.query<{ generation_id: string }>(
        'SELECT generation_id FROM active_projection_generation WHERE projection_name = $1',
        [PROJECTION_NAME],
      ),
      this.#database.pool.query<StatusRow>(
        `SELECT g.generation_id,
                g.status,
                g.content_sha256,
                g.source_watermarks,
                g.started_at,
                g.completed_at,
                (SELECT count(*)::int FROM store_day_totals t WHERE t.generation_id = g.generation_id)
                  AS row_count
           FROM projection_generations g
          WHERE g.projection_name = $1
          ORDER BY g.started_at DESC, g.generation_id DESC
          LIMIT 1`,
        [PROJECTION_NAME],
      ),
    ]);
    const generation = latest.rows[0];

    return {
      activeGenerationId: active.rows[0]?.generation_id ?? null,
      latestGenerationId: generation?.generation_id ?? null,
      status: generation?.status ?? null,
      rowCount: generation?.row_count ?? 0,
      contentSha256: generation?.content_sha256 ?? null,
      sourceWatermarks: generation?.source_watermarks ?? {},
      startedAt: generation?.started_at.toISOString() ?? null,
      completedAt: generation?.completed_at?.toISOString() ?? null,
    };
  }

  #build(
    generationId: string,
  ): Promise<{ hash: CanonicalTotalsHash; watermarks: Record<string, string> }> {
    return this.#database.withTransaction(async (client) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');

      const active = await client.query<{
        generation_id: string;
        content_sha256: string | null;
      }>(
        `SELECT a.generation_id, g.content_sha256
           FROM active_projection_generation a
           JOIN projection_generations g ON g.generation_id = a.generation_id
          WHERE a.projection_name = $1`,
        [PROJECTION_NAME],
      );
      const activeGenerationId = active.rows[0]?.generation_id ?? null;
      const activeSha256 = active.rows[0]?.content_sha256 ?? null;

      if (activeGenerationId !== null) {
        // The active generation must still be the rows it claims to be before we publish a new one.
        const hash = await this.#hashRows(client, activeGenerationId);

        if (hash === null || hash.sha256 !== activeSha256) {
          throw new AppError(
            'BUSINESS_RULE_VIOLATION',
            'The active generation does not match its recorded content; the rebuild was not published',
            { details: { projection: PROJECTION_NAME, generationId: activeGenerationId } },
          );
        }
      }

      await this.#aggregate(client, generationId);

      const violations = await client.query<{ violations: number }>(
        `SELECT count(*)::int AS violations
           FROM store_day_totals
          WHERE generation_id = $1
            AND (
              sales_minor < 0 OR returns_minor < 0 OR voids_minor < 0
              OR net_sales_minor <> sales_minor - returns_minor - voids_minor + adjustments_minor
            )`,
        [generationId],
      );
      const violationCount = violations.rows[0]?.violations ?? 0;

      if (violationCount > 0) {
        throw new AppError(
          'BUSINESS_RULE_VIOLATION',
          'The rebuilt totals fail the store-day invariant and were not published',
          { details: { generationId, violations: violationCount } },
        );
      }

      const rows = await client.query<TotalsDbRow>(
        `SELECT store_id,
                business_day::text AS business_day,
                currency_code,
                sales_minor::text AS sales_minor,
                returns_minor::text AS returns_minor,
                voids_minor::text AS voids_minor,
                adjustments_minor::text AS adjustments_minor,
                net_sales_minor::text AS net_sales_minor
           FROM store_day_totals
          WHERE generation_id = $1
          ORDER BY store_id, business_day, currency_code`,
        [generationId],
      );
      const hash = hashStoreDayTotals(rows.rows.map(toStoreDayTotalsRow));

      const watermarkRows = await client.query<WatermarkRow>(
        `SELECT store_id, max(partition_sequence)::text AS sequence
           FROM financial_postings
          GROUP BY store_id
          ORDER BY store_id`,
      );
      const watermarks = Object.fromEntries(
        watermarkRows.rows.map((row) => [row.store_id, row.sequence]),
      );

      await client.query(
        `UPDATE projection_generations
            SET status = 'READY',
                content_sha256 = $2,
                source_watermarks = $3::jsonb,
                completed_at = now()
          WHERE generation_id = $1`,
        [generationId, hash.sha256, JSON.stringify(watermarks)],
      );

      return { hash, watermarks };
    });
  }

  #hashRows(client: PoolClient, generationId: string): Promise<CanonicalTotalsHash | null> {
    return client
      .query<TotalsDbRow>(
        `SELECT store_id,
                business_day::text AS business_day,
                currency_code,
                sales_minor::text AS sales_minor,
                returns_minor::text AS returns_minor,
                voids_minor::text AS voids_minor,
                adjustments_minor::text AS adjustments_minor,
                net_sales_minor::text AS net_sales_minor
           FROM store_day_totals
          WHERE generation_id = $1`,
        [generationId],
      )
      .then((result) =>
        result.rows.length === 0 ? null : hashStoreDayTotals(result.rows.map(toStoreDayTotalsRow)),
      );
  }

  async #aggregate(client: PoolClient, generationId: string): Promise<void> {
    await client.query(
      `INSERT INTO store_day_totals (
         generation_id, store_id, business_day, currency_code,
         sales_minor, returns_minor, voids_minor, adjustments_minor, net_sales_minor
       )
       SELECT $1,
              store_id,
              posting_business_day,
              currency_code,
              COALESCE(SUM(signed_amount_minor) FILTER (WHERE category = 'SALES'), 0),
              COALESCE(SUM(-signed_amount_minor) FILTER (WHERE category = 'RETURNS'), 0),
              COALESCE(SUM(-signed_amount_minor) FILTER (WHERE category = 'VOIDS'), 0),
              COALESCE(SUM(signed_amount_minor) FILTER (WHERE category = 'ADJUSTMENTS'), 0),
              COALESCE(SUM(signed_amount_minor) FILTER (WHERE category = 'SALES'), 0)
                - COALESCE(SUM(-signed_amount_minor) FILTER (WHERE category = 'RETURNS'), 0)
                - COALESCE(SUM(-signed_amount_minor) FILTER (WHERE category = 'VOIDS'), 0)
                + COALESCE(SUM(signed_amount_minor) FILTER (WHERE category = 'ADJUSTMENTS'), 0)
         FROM financial_postings
        GROUP BY store_id, posting_business_day, currency_code`,
      [generationId],
    );
  }

  async #markFailed(generationId: string): Promise<void> {
    await this.#database.pool.query(
      `UPDATE projection_generations
          SET status = 'FAILED', completed_at = COALESCE(completed_at, now())
        WHERE generation_id = $1`,
      [generationId],
    );
  }
}

function toStoreDayTotalsRow(row: TotalsDbRow): StoreDayTotalsRow {
  return {
    storeId: row.store_id,
    businessDay: row.business_day,
    currencyCode: row.currency_code,
    salesMinor: BigInt(row.sales_minor),
    returnsMinor: BigInt(row.returns_minor),
    voidsMinor: BigInt(row.voids_minor),
    adjustmentsMinor: BigInt(row.adjustments_minor),
    netSalesMinor: BigInt(row.net_sales_minor),
  };
}
