import type { PoolClient } from 'pg';

import type { Database } from '../../../shared/db/database.js';
import type {
  BusinessDayCloser,
  BusinessDayCloseOutcome,
  CloseBusinessDayRequest,
  DueBusinessDay,
} from '../application/business-day-closer.js';
import { closeBusinessDayInTransaction, listDueBusinessDays } from './business-day-ledger.js';

/**
 * PostgreSQL implementation of the close use case (T021).
 *
 * `close` owns one bounded transaction. `closeInTransaction` is the same operation on a caller's
 * client, which is what makes an atomic close-plus-something-else possible and lets a test prove
 * that a failure before commit leaves the day OPEN.
 */
export class PostgresBusinessDayCloser implements BusinessDayCloser {
  readonly #database: Database;

  constructor(database: Database) {
    this.#database = database;
  }

  async close(request: CloseBusinessDayRequest): Promise<BusinessDayCloseOutcome> {
    return this.#database.withTransaction((client) => this.closeInTransaction(client, request));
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
}
