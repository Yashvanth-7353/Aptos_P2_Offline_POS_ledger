import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { Client } from 'pg';
import type { Logger } from 'pino';

import { Database } from '../database.js';
import { runMigrations } from '../migrations.js';

/**
 * Test-only PostgreSQL harness.
 *
 * Integration tests must never read or mutate the developer's database. Each suite creates a
 * throw-away database with a generated name, applies migrations or fixtures there, and drops it
 * afterwards. Test-only code lives under `testing/`, which is excluded from the production build.
 */

/** Matches the local Compose service in `compose.yaml`; tests that need another server override it. */
export const DEFAULT_DATABASE_URL = 'postgres://aptos:aptos@localhost:5432/aptos_p2';

/** Absolute path to the repository's migration directory, resolved from this module. */
export const REPOSITORY_MIGRATIONS_DIRECTORY = fileURLToPath(
  new URL('../../../../migrations/', import.meta.url),
);

export interface PostgresAvailability {
  readonly available: boolean;
  readonly reason?: string;
}

export interface ScratchDatabase {
  readonly databaseName: string;
  readonly database: Database;
  /** Close the pool, then drop the database. Safe to call once, from `afterAll`. */
  drop(): Promise<void>;
}

export function databaseUrlFromEnvironment(): string {
  return process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
}

/** Host and database only: a connection URL carries a password and must never be printed. */
export function describeDatabaseTarget(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.hostname}:${parsed.port || '5432'}${parsed.pathname}`;
  } catch {
    return '(unparseable DATABASE_URL)';
  }
}

/** Check once per suite whether a server is reachable, so absence produces a skip and not a failure. */
export async function probePostgres(
  connectionString: string = databaseUrlFromEnvironment(),
): Promise<PostgresAvailability> {
  const client = new Client({ connectionString, connectionTimeoutMillis: 2_000 });

  try {
    await client.connect();
    await client.query('SELECT 1');
    return { available: true };
  } catch (error) {
    return { available: false, reason: error instanceof Error ? error.message : String(error) };
  } finally {
    await client.end().catch(() => undefined);
  }
}

/**
 * Create an isolated database for one test suite.
 *
 * The identifier is generated from a UUID and cannot contain user input; PostgreSQL does not accept
 * parameters in `CREATE DATABASE`, so this is the one place a name is interpolated into SQL.
 */
export async function createScratchDatabase(
  logger: Logger,
  connectionString: string = databaseUrlFromEnvironment(),
): Promise<ScratchDatabase> {
  const databaseName = `aptos_p2_test_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const admin = new Client({ connectionString, connectionTimeoutMillis: 5_000 });
  await admin.connect();

  try {
    await admin.query(`CREATE DATABASE ${databaseName}`);
  } catch (error) {
    await admin.end().catch(() => undefined);
    throw error;
  }

  const database = new Database(
    {
      connectionString: withDatabaseName(connectionString, databaseName),
      applicationName: 'aptos-p2-pos-ledger:test',
      maxConnections: 4,
      connectionTimeoutMs: 5_000,
      idleTimeoutMs: 1_000,
      statementTimeoutMs: 5_000,
    },
    logger,
  );

  return {
    databaseName,
    database,
    async drop() {
      await database.close();
      await admin.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`);
      await admin.end();
    },
  };
}

/** Apply the repository's real migrations to a scratch database. */
export function runRepositoryMigrations(database: Database, logger?: Logger) {
  return runMigrations(database.pool, REPOSITORY_MIGRATIONS_DIRECTORY, logger);
}

function withDatabaseName(url: string, databaseName: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${databaseName}`;
  return parsed.toString();
}
