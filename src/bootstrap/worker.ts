import type { Logger } from 'pino';

import { createLogger } from '../shared/logging/logger.js';
import { BatchWorker } from '../workers/batch/batch-worker.js';
import type { BatchProcessor } from '../workers/batch/batch-processor.js';
import { loadConfig, type AppConfig } from './config/app-config.js';
import { openDatabase } from './database.js';

/**
 * Start the worker process role (`STACK.md` §2.1).
 *
 * The composition root owns the pool and the worker's run loop, stops claiming on SIGTERM/SIGINT,
 * waits for the in-flight batch to finish, then closes the pool. The business processor is injected
 * by the caller: sale/return/void processing arrives with T019.
 */

export interface WorkerStartOptions {
  readonly config?: AppConfig;
  readonly logger?: Logger;
  readonly concurrency?: number;
  readonly maxAttempts?: number;
  readonly pollIntervalMs?: number;
  /** Tests drive `stop()` themselves; production wires the signals. */
  readonly handleSignals?: boolean;
}

export interface WorkerHandle {
  /** Stop claiming, wait for the in-flight batch, close the pool. Idempotent. */
  stop(): Promise<void>;
}

export function startWorker(
  processor: BatchProcessor,
  options: WorkerStartOptions = {},
): WorkerHandle {
  const config = options.config ?? loadConfig();
  const logger =
    options.logger ?? createLogger({ level: config.logLevel, environment: config.nodeEnv });
  const database = openDatabase(config, logger, 'worker');
  const worker = new BatchWorker({
    database,
    processor,
    logger,
    ...(options.maxAttempts === undefined ? {} : { maxAttempts: options.maxAttempts }),
    ...(options.pollIntervalMs === undefined ? {} : { pollIntervalMs: options.pollIntervalMs }),
  });

  let stopping: Promise<void> | undefined;

  const run = worker
    .run(options.concurrency === undefined ? {} : { concurrency: options.concurrency })
    .catch((error: unknown) => {
      logger.error({ err: error }, 'worker stopped unexpectedly');
      process.exitCode = 1;
    });

  const stop = (signal?: string): Promise<void> => {
    stopping ??= (async () => {
      if (signal !== undefined) {
        logger.info({ signal }, 'stopping the worker');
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
