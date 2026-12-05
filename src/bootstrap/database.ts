import type { Logger } from 'pino';

import { Database, type DatabaseConnectionSettings } from '../shared/db/database.js';
import { SERVICE_NAME } from '../shared/service-info.js';
import type { AppConfig } from './config/app-config.js';

/**
 * Composition root for the database pool.
 *
 * Concrete wiring lives here so neither configuration nor the pool has to know about the other,
 * and so every process role creates exactly one pool with the same rules.
 */

/** Refuse to hang at startup when PostgreSQL is unreachable; a slow connect is a deployment fault. */
const CONNECTION_TIMEOUT_MS = 5_000;

/** Return idle sessions to the server instead of holding them for the life of the process. */
const IDLE_TIMEOUT_MS = 30_000;

export type ProcessRole = 'api' | 'worker' | 'day-close' | 'simulator' | 'migrate';

/** Map validated configuration onto pool settings; `application_name` identifies the role in `pg_stat_activity`. */
export function databaseSettingsFrom(
  config: AppConfig,
  role: ProcessRole,
): DatabaseConnectionSettings {
  return {
    connectionString: config.databaseUrl,
    applicationName: `${SERVICE_NAME}:${role}`,
    maxConnections: config.databasePoolMax,
    connectionTimeoutMs: CONNECTION_TIMEOUT_MS,
    idleTimeoutMs: IDLE_TIMEOUT_MS,
    statementTimeoutMs: config.databaseStatementTimeoutMs,
  };
}

/** Create the process-wide pool. The caller owns it and must `close()` it on shutdown. */
export function openDatabase(config: AppConfig, logger: Logger, role: ProcessRole): Database {
  return new Database(databaseSettingsFrom(config, role), logger);
}
