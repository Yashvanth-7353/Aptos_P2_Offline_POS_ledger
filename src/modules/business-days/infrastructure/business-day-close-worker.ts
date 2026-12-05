import type { Logger } from 'pino';

import type {
  BusinessDayCloser,
  BusinessDayCloseOutcome,
} from '../application/business-day-closer.js';

/**
 * Scheduled business-day close (T021).
 *
 * Each due day is closed in its own transaction, so one bad day cannot roll back another. The loop
 * is bounded, stops claiming new work on `stop()`, and never throws out of `run()`: a database
 * outage is logged and retried after the poll interval, and the day stays OPEN so the next attempt
 * simply repeats the same idempotent close.
 */

export const DEFAULT_CLOSE_POLL_INTERVAL_MS = 60_000;
export const DEFAULT_CLOSE_BATCH_SIZE = 50;

export interface BusinessDayCloseWorkerOptions {
  readonly closer: BusinessDayCloser;
  readonly logger: Logger;
  /** Idle wait between polls; also the upper bound on shutdown latency while idle. */
  readonly pollIntervalMs?: number;
  /** Maximum days closed by one poll. */
  readonly batchSize?: number;
  /** Injected sleep, so shutdown tests do not wait a real interval. */
  readonly sleep?: (milliseconds: number) => Promise<void>;
}

export interface DueCloseFailure {
  readonly storeId: string;
  readonly businessDay: string;
  readonly error: unknown;
}

export interface CloseDueReport {
  readonly closed: readonly BusinessDayCloseOutcome[];
  readonly failed: readonly DueCloseFailure[];
}

export class BusinessDayCloseWorker {
  readonly #closer: BusinessDayCloser;
  readonly #logger: Logger;
  readonly #pollIntervalMs: number;
  readonly #batchSize: number;
  readonly #sleep: (milliseconds: number) => Promise<void>;
  #stopping = false;
  #run: Promise<void> | undefined;

  constructor(options: BusinessDayCloseWorkerOptions) {
    this.#closer = options.closer;
    this.#logger = options.logger;
    this.#pollIntervalMs = assertNonNegative(
      options.pollIntervalMs ?? DEFAULT_CLOSE_POLL_INTERVAL_MS,
      'pollIntervalMs',
    );
    this.#batchSize = assertPositive(options.batchSize ?? DEFAULT_CLOSE_BATCH_SIZE, 'batchSize');
    this.#sleep =
      options.sleep ??
      ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  }

  /** True after {@link stop} has been called; no further day is closed by the loop. */
  get stopping(): boolean {
    return this.#stopping;
  }

  /** Close every day that is currently due, one transaction per day. */
  async runOnce(now: Date = new Date()): Promise<CloseDueReport> {
    const due = await this.#closer.listDue(now, this.#batchSize);
    const closed: BusinessDayCloseOutcome[] = [];
    const failed: DueCloseFailure[] = [];

    for (const day of due) {
      try {
        const outcome = await this.#closer.close({
          storeId: day.storeId,
          businessDay: day.businessDay,
          now,
        });

        closed.push(outcome);
        this.#logger.info(
          {
            storeId: outcome.storeId,
            businessDay: outcome.businessDay,
            closeId: outcome.closeId,
            totalsSha256: outcome.totalsSha256,
            alreadyClosed: outcome.alreadyClosed,
            unresolvedDependencyCount: outcome.unresolvedDependencyCount,
            undrainedBatchCount: outcome.undrainedBatchCount,
          },
          'business day closed',
        );
      } catch (error) {
        // One unreachable or inconsistent day must not block the rest of the backlog. The day
        // stays OPEN because its close transaction rolled back, so the next poll retries it.
        failed.push({ storeId: day.storeId, businessDay: day.businessDay, error });
        this.#logger.error(
          { storeId: day.storeId, businessDay: day.businessDay, err: error },
          'business-day close failed',
        );
      }
    }

    return { closed, failed };
  }

  /** Poll until {@link stop}. Never rejects: failures are logged and retried. */
  async run(): Promise<void> {
    if (this.#run !== undefined) {
      throw new Error('the business-day close worker is already running');
    }

    this.#run = this.#pollLoop();

    try {
      await this.#run;
    } finally {
      this.#run = undefined;
    }
  }

  /** Stop closing new days and wait for the in-flight close. Idempotent. */
  async stop(): Promise<void> {
    this.#stopping = true;
    await this.#run;
  }

  async #pollLoop(): Promise<void> {
    while (!this.#stopping) {
      let progressed = false;

      try {
        const report = await this.runOnce();
        progressed = report.closed.length > 0;
      } catch (error) {
        // Listing due days failed (for example the database is down): keep the process alive and
        // retry after the poll interval. Nothing was closed, so no state needs repairing.
        this.#logger.error({ err: error }, 'business-day close poll failed');
      }

      if (!progressed) {
        await this.#sleep(this.#pollIntervalMs);
      }
    }
  }
}

function assertPositive(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }

  return value;
}

function assertNonNegative(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer`);
  }

  return value;
}
