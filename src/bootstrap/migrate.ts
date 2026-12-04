import { fileURLToPath } from 'node:url';

import { runMigrations } from '../shared/db/migrations.js';
import { createLogger } from '../shared/logging/logger.js';
import { loadConfig, type AppConfig } from './config/app-config.js';
import { openDatabase } from './database.js';

/**
 * Migration entry point: `npm run db:migrate`.
 *
 * Runs outside the API and worker processes so schema changes never race a request or a batch.
 * The directory is resolved from this module's URL rather than the working directory, so the
 * command behaves the same from the repository root and inside a container.
 */
const migrationsDirectory = fileURLToPath(new URL('../../migrations/', import.meta.url));

async function main(): Promise<number> {
  let config: AppConfig;

  try {
    config = loadConfig();
  } catch (error) {
    // The logger needs validated configuration, so a configuration failure is reported here.
    // The message names variables and reasons only; it never contains their values.
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }

  const logger = createLogger({ level: config.logLevel, environment: config.nodeEnv });
  const database = openDatabase(config, logger, 'migrate');

  try {
    const report = await runMigrations(database.pool, migrationsDirectory, logger);

    if (report.unknownAppliedVersions.length > 0) {
      logger.warn(
        { versions: report.unknownAppliedVersions },
        'migrations applied in this database have no file on disk',
      );
    }

    logger.info(
      {
        discovered: report.discovered,
        applied: report.applied.map((migration) => migration.version),
        alreadyApplied: report.alreadyApplied.length,
      },
      'database migrations complete',
    );

    return 0;
  } catch (error) {
    logger.error({ err: error }, 'database migrations failed');
    return 1;
  } finally {
    await database.close();
  }
}

process.exitCode = await main();
