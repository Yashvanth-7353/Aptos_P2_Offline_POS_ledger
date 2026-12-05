import { buildApp } from '../api/app.js';
import { PostgresTerminalAuthenticator } from '../api/terminal-authenticator.js';
import { PostgresIngestionRepository } from '../modules/ingestion/infrastructure/postgres-ingestion-repository.js';
import { PostgresReportingRepository } from '../modules/reporting/infrastructure/postgres-reporting-repository.js';
import { createLogger } from '../shared/logging/logger.js';
import { loadConfig } from './config/app-config.js';
import { openDatabase } from './database.js';

/**
 * Start the API process role (`STACK.md` §2).
 *
 * The composition root creates exactly one pool and one Fastify instance, logs no secrets, and on
 * SIGTERM/SIGINT stops accepting requests before closing the pool so an in-flight request is not cut
 * off mid-transaction.
 */
export async function startApi(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel, environment: config.nodeEnv });
  const database = openDatabase(config, logger, 'api');
  const authenticator = new PostgresTerminalAuthenticator(database);
  const ingestion = new PostgresIngestionRepository(database);
  const reporting = new PostgresReportingRepository(database);
  const app = buildApp({
    logger,
    database,
    authenticator,
    ingestion: {
      repository: ingestion,
      batchMaxEvents: config.batchMaxEvents,
      batchMaxBytes: config.batchMaxBytes,
    },
    reporting,
  });

  let shuttingDown = false;

  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }

    shuttingDown = true;
    logger.info({ signal }, 'shutting down the API');

    try {
      await app.close();
      await database.close();
    } catch (error) {
      logger.error({ err: error }, 'failed to shut down cleanly');
      process.exitCode = 1;
    }
  };

  process.once('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.once('SIGINT', () => {
    void shutdown('SIGINT');
  });

  try {
    await app.listen({ host: config.apiHost, port: config.apiPort });
  } catch (error) {
    logger.error({ err: error }, 'failed to start the API');
    await database.close();
    throw error;
  }
}
