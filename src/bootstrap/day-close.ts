import type { Logger } from 'pino';

import { createLogger } from '../shared/logging/logger.js';
import { BusinessDayCloseWorker } from '../modules/business-days/infrastructure/business-day-close-worker.js';
import { PostgresBusinessDayCloser } from '../modules/business-days/infrastructure/postgres-business-day-closer.js';
import { SalesBatchProcessor } from '../modules/sales/infrastructure/sales-batch-processor.js';
import { BatchWorkerBacklogDrainer } from '../workers/batch/backlog-drainer.js';
import { BatchWorker } from '../workers/batch/batch-worker.js';
import { loadConfig, type AppConfig } from './config/app-config.js';
import { openDatabase } from './database.js';

/**
 * Start the scheduled day-close process role (`STACK.md` §7.4).
 *
 * The composition root owns the pool, the closer and the poll loop. On SIGTERM/SIGINT it stops
 * closing new days, waits for the in-flight close to commit or roll back, then closes the pool.
 * Closing is idempotent, so a restart mid-backlog is always safe.
 */

export interface DayCloseStartOptions {
  readonly config?: AppConfig;
  readonly logger?: Logger;
  readonly pollIntervalMs?: number;
  readonly batchSize?: number;
  /** Tests drive `stop()` themselves; production wires the signals. */
  readonly handleSignals?: boolean;
}

export interface DayCloseHandle {
  /** Stop closing new days, wait for the in-flight close, close the pool. Idempotent. */
  stop(): Promise<void>;
}

export function startDayClose(options: DayCloseStartOptions = {}): DayCloseHandle {
  const config = options.config ?? loadConfig();
  const logger =
    options.logger ?? createLogger({ level: config.logLevel, environment: config.nodeEnv });
  const database = openDatabase(config, logger, 'day-close');
  // The close drains the store's backlog before it seals, and it needs the wait-claim path, so it
  // reuses the batch worker rather than opening a second implementation of batch processing.
  const drainer = new BatchWorkerBacklogDrainer(
    new BatchWorker({ database, processor: new SalesBatchProcessor(), logger }),
  );
  const closer = new PostgresBusinessDayCloser(database, drainer);
  const worker = new BusinessDayCloseWorker({
    closer,
    logger,
    ...(options.pollIntervalMs === undefined ? {} : { pollIntervalMs: options.pollIntervalMs }),
    ...(options.batchSize === undefined ? {} : { batchSize: options.batchSize }),
  });

  let stopping: Promise<void> | undefined;

  const run = worker.run().catch((error: unknown) => {
    logger.error({ err: error }, 'business-day close worker stopped unexpectedly');
    process.exitCode = 1;
  });

  const stop = (signal?: string): Promise<void> => {
    stopping ??= (async () => {
      if (signal !== undefined) {
        logger.info({ signal }, 'stopping the business-day close worker');
      }

      await worker.stop();
      await run;
      await database.close();
    })();

    return stopping;
  };

  if (options.handleSignals !== false) {
    process.once('SIGTERM', () => {
      void stop('SIGTERM');
    });
    process.once('SIGINT', () => {
      void stop('SIGINT');
    });
  }

  return { stop: () => stop() };
}
