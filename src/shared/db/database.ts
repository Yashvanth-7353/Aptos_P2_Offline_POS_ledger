import { performance } from 'node:perf_hooks';

import type { Logger } from 'pino';
import { Pool, type PoolClient } from 'pg';

/**
 * One bounded PostgreSQL connection pool per process (STACK.md §2, CONVENTIONS.md §7).
 *
 * The pool is created once by the composition root and shared by every repository in that
 * process. It is never created per request: a per-request pool would defeat connection reuse
 * and multiply the number of server sessions under load.
 */

export interface DatabaseConnectionSettings {
  /** PostgreSQL connection URL; credentials come from validated configuration, never literals. */
  readonly connectionString: string;
  /** Sent as `application_name` so `pg_stat_activity` identifies the process role. */
  readonly applicationName: string;
  /** Hard upper bound on simultaneous sessions held by this process. */
  readonly maxConnections: number;
  /** Fail fast instead of queueing forever when the server is unreachable. */
  readonly connectionTimeoutMs: number;
  /** Close sessions that sit idle this long, returning capacity to the server. */
  readonly idleTimeoutMs: number;
  /** Server-side cap on a single statement. `0` disables the cap (used by migrations). */
  readonly statementTimeoutMs: number;
}

export interface DatabaseHealth {
  readonly ok: boolean;
  /** Round-trip time of a `SELECT 1`, in milliseconds. */
  readonly latencyMs: number;
  readonly error?: Error;
}

export class Database {
  readonly #pool: Pool;
  readonly #logger: Logger;
  #closed = false;

  constructor(settings: DatabaseConnectionSettings, logger: Logger) {
    if (!Number.isInteger(settings.maxConnections) || settings.maxConnections < 1) {
      throw new Error('maxConnections must be a positive integer');
    }

    this.#logger = logger;
    this.#pool = new Pool({
      connectionString: settings.connectionString,
      application_name: settings.applicationName,
      max: settings.maxConnections,
      connectionTimeoutMillis: settings.connectionTimeoutMs,
      idleTimeoutMillis: settings.idleTimeoutMs,
      // Session-level timeouts are applied at connection time so even the first statement on a
      // fresh client is bounded. node-postgres has no pool option for `statement_timeout`.
      options: `-c statement_timeout=${settings.statementTimeoutMs}`,
    });

    // An idle client that loses its connection emits `error` on the pool. Without a listener,
    // Node treats that as an unhandled error event and terminates the process.
    this.#pool.on('error', (error) => {
      this.#logger.error({ err: error }, 'idle PostgreSQL client error');
    });
  }

  /** The underlying pool, for repositories that only need `query`/`connect`. */
  get pool(): Pool {
    return this.#pool;
  }

  /**
   * Check out one client, run `work`, and always release the client.
   *
   * Use this for read-only or single-statement work on a dedicated session (for example an
   * advisory lock). Multi-statement writes belong in {@link withTransaction}.
   */
  async withConnection<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.#pool.connect();

    try {
      return await work(client);
    } finally {
      client.release();
    }
  }

  /**
   * Run `work` inside one explicit transaction on one client (CONVENTIONS.md §7).
   *
   * The client is not released until the transaction finishes, so every statement in `work`
   * observes the same session and transaction. A failure rolls back the whole unit of work and
   * rethrows the original error; if the rollback itself fails, that secondary error is logged
   * rather than replacing the error that caused the failure.
   */
  async withTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    return this.withConnection(async (client) => {
      await client.query('BEGIN');

      try {
        const result = await work(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackError) {
          this.#logger.error(
            { err: rollbackError },
            'failed to roll back PostgreSQL transaction; original error preserved',
          );
        }

        throw error;
      }
    });
  }

  /**
   * Run read-only `work` inside one `REPEATABLE READ` transaction.
   *
   * A multi-query report must not observe one statement before a batch commits and the next after
   * it: it either sees the complete batch or none of it (`STACK.md` §7.3). Read-only is enforced by
   * the server, so a reporting path cannot accidentally write.
   */
  async withReadSnapshot<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    return this.withConnection(async (client) => {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');

      try {
        const result = await work(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackError) {
          this.#logger.error(
            { err: rollbackError },
            'failed to roll back read-only PostgreSQL snapshot; original error preserved',
          );
        }

        throw error;
      }
    });
  }

  /** Readiness probe: verifies the process can actually reach the database. */
  async checkHealth(): Promise<DatabaseHealth> {
    const startedAt = performance.now();

    try {
      await this.#pool.query('SELECT 1');
      return { ok: true, latencyMs: Math.round(performance.now() - startedAt) };
    } catch (error) {
      return {
        ok: false,
        latencyMs: Math.round(performance.now() - startedAt),
        error: error instanceof Error ? error : new Error(String(error)),
      };
    }
  }

  /**
   * Close the pool and release every session.
   *
   * Idempotent, so a signal handler and a `finally` block can both call it. Sessions still
   * running a query are allowed to finish before the pool resolves.
   */
  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }

    this.#closed = true;
    await this.#pool.end();
  }
}
