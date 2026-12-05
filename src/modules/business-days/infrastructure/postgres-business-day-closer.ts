import type { PoolClient } from 'pg';

import type { Database } from '../../../shared/db/database.js';
import { AppError } from '../../../shared/errors/app-error.js';
import { businessDayWindow } from '../../../shared/time/business-day.js';
import { loadStoreClock } from '../../stores/infrastructure/store-clock.js';
import type {
  BacklogDrainOutcome,
  BusinessDayBacklogDrainer,
  BusinessDayCloser,
  BusinessDayCloseOutcome,
  CloseBusinessDayRequest,
  DueBusinessDay,
} from '../application/business-day-closer.js';
import {
  BacklogNotDrainedError,
  closeBusinessDayInTransaction,
  listDueBusinessDays,
} from './business-day-ledger.js';

/** A close drains at most this many batches in one call, then leaves the rest to the next poll. */
const MAX_DRAIN_BATCHES_PER_CLOSE = 1_000;

/** The drain-then-seal pair is retried this many times when a batch lands mid-close. */
const MAX_CLOSE_ATTEMPTS = 3;

/**
 * PostgreSQL implementation of the close use case (T021).
 *
 * `close` drains the store's accepted backlog, then seals in its own transaction (ADR-022). A day
 * only seals once no batch the store delivered before the cutoff is left unprocessed, so those
 * events stay in their own business day instead of becoming adjustments.
 *
 * `closeInTransaction` is the sealing transaction only, on a caller's client. It refuses to seal a
 * backlogged day (`BacklogNotDrainedError`), which keeps an atomic close-plus-something-else honest
 * and lets a test prove a failure before commit leaves the day OPEN.
 */
export class PostgresBusinessDayCloser implements BusinessDayCloser {
  readonly #database: Database;
  readonly #drainer: BusinessDayBacklogDrainer;

  constructor(database: Database, drainer: BusinessDayBacklogDrainer) {
    this.#database = database;
    this.#drainer = drainer;
  }

  async close(request: CloseBusinessDayRequest): Promise<BusinessDayCloseOutcome> {
    const store = await this.#database.withConnection((client) =>
      loadStoreClock(client, request.storeId),
    );
    const window = businessDayWindow(
      request.businessDay,
      store.timezone,
      store.business_day_cutoff,
    );

    for (let attempt = 1; attempt <= MAX_CLOSE_ATTEMPTS; attempt += 1) {
      await this.#drainBacklog(request.storeId, window.endsAt);

      try {
        return await this.#database.withTransaction((client) =>
          this.closeInTransaction(client, request),
        );
      } catch (error) {
        // A batch accepted while the drain was finishing can still be counted by the seal. Drain
        // again rather than sealing over it; the day is untouched because the transaction rolled
        // back.
        if (error instanceof BacklogNotDrainedError && attempt < MAX_CLOSE_ATTEMPTS) {
          continue;
        }

        throw error;
      }
    }

    throw new AppError(
      'INTERNAL_ERROR',
      `Closing store ${request.storeId} day ${request.businessDay} exited without a result`,
    );
  }

  async closeInTransaction(
    client: PoolClient,
    request: CloseBusinessDayRequest,
  ): Promise<BusinessDayCloseOutcome> {
    return closeBusinessDayInTransaction(client, request);
  }

  async listDue(now: Date, limit: number): Promise<DueBusinessDay[]> {
    return this.#database.withConnection((client) => listDueBusinessDays(client, now, limit));
  }

  async #drainBacklog(storeId: string, receivedBefore: Date): Promise<void> {
    for (let processed = 0; processed < MAX_DRAIN_BATCHES_PER_CLOSE; processed += 1) {
      const outcome: BacklogDrainOutcome = await this.#drainer.processNextBacklogBatch({
        storeId,
        receivedBefore,
      });

      if (outcome === 'IDLE') {
        return;
      }
    }

    throw new AppError(
      'BUSINESS_RULE_VIOLATION',
      `Store ${storeId} has more than ${MAX_DRAIN_BATCHES_PER_CLOSE} accepted batches received before the cutoff; the day close will retry on its next pass`,
    );
  }
}
