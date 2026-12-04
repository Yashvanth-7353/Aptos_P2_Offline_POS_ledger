import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createLogger } from '../logging/logger.js';
import { Database } from './database.js';
import { MigrationError, runMigrations } from './migrations.js';

/**
 * Integration tests against a real PostgreSQL server.
 *
 * They exercise the pool and the migration runner against a throw-away database, because a
 * mocked `pg` would prove nothing about transactions, advisory locks, or DDL. When no server is
 * reachable the suite is skipped with the reason recorded in the output rather than silently
 * passing.
 */
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const BASE_DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://aptos:aptos@localhost:5432/aptos_p2';
const logger = createLogger({ level: 'silent', environment: 'test' });
const temporaryDirectories: string[] = [];

interface ProbeResult {
  readonly available: boolean;
  readonly reason?: string;
}

async function probeDatabase(): Promise<ProbeResult> {
  const client = new Client({
    connectionString: BASE_DATABASE_URL,
    connectionTimeoutMillis: 2_000,
  });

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

/** Host and database only: the URL carries a password and must not be printed in test output. */
function describeTarget(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.hostname}:${parsed.port || '5432'}${parsed.pathname}`;
  } catch {
    return '(unparseable DATABASE_URL)';
  }
}

function withDatabase(url: string, databaseName: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${databaseName}`;
  return parsed.toString();
}

async function createMigrationDirectory(files: Record<string, string>): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aptos-p2-migrations-'));
  temporaryDirectories.push(directory);

  for (const [fileName, sql] of Object.entries(files)) {
    await writeFile(join(directory, fileName), sql, 'utf8');
  }

  return directory;
}

const probe = await probeDatabase();

if (!probe.available) {
  console.warn(
    `PostgreSQL is not reachable at ${describeTarget(BASE_DATABASE_URL)}; skipping database integration tests (${probe.reason ?? 'unknown reason'}). Start it with "docker compose up -d postgres".`,
  );
}

const describeWithDatabase = probe.available ? describe : describe.skip;

describeWithDatabase('PostgreSQL database infrastructure', () => {
  const scratchDatabaseName = `aptos_p2_test_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  let admin: Client;
  let database: Database | undefined;

  async function countRows(tableName: string): Promise<number> {
    // The table name is a literal in every call site; values always use parameters.
    const result = await database?.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM ${tableName}`,
    );
    return Number(result?.rows[0]?.count ?? '0');
  }

  beforeAll(async () => {
    admin = new Client({ connectionString: BASE_DATABASE_URL, connectionTimeoutMillis: 5_000 });
    await admin.connect();

    // Identifiers cannot be parameterised. This name is generated from a UUID, so it cannot
    // contain user input; each test run therefore gets an isolated database.
    await admin.query(`CREATE DATABASE ${scratchDatabaseName}`);

    database = new Database(
      {
        connectionString: withDatabase(BASE_DATABASE_URL, scratchDatabaseName),
        applicationName: 'aptos-p2-pos-ledger:test',
        maxConnections: 4,
        connectionTimeoutMs: 5_000,
        idleTimeoutMs: 1_000,
        statementTimeoutMs: 5_000,
      },
      logger,
    );
  });

  afterAll(async () => {
    if (database !== undefined) {
      await database.close();
    }

    await admin.query(`DROP DATABASE IF EXISTS ${scratchDatabaseName} WITH (FORCE)`);
    await admin.end();

    await Promise.all(
      temporaryDirectories
        .splice(0)
        .map((directory) => rm(directory, { recursive: true, force: true })),
    );
  });

  it('checks out a pooled connection and reports the expected database', async () => {
    const currentDatabase = await database?.withConnection(async (client) => {
      const result = await client.query<{ name: string }>('SELECT current_database() AS name');
      return result.rows[0]?.name;
    });

    expect(currentDatabase).toBe(scratchDatabaseName);
  });

  it('commits every statement of one transaction', async () => {
    await database?.withTransaction(async (client) => {
      await client.query('CREATE TABLE tx_probe (id integer PRIMARY KEY)');
      await client.query('INSERT INTO tx_probe (id) VALUES ($1)', [1]);
    });

    expect(await countRows('tx_probe')).toBe(1);
  });

  it('rolls back the whole transaction and preserves the original error', async () => {
    const failure = async () =>
      database?.withTransaction(async (client) => {
        await client.query('INSERT INTO tx_probe (id) VALUES ($1)', [2]);
        throw new Error('deliberate failure');
      });

    await expect(failure()).rejects.toThrow('deliberate failure');
    // The insert happened before the failure, so the rollback is what kept it out of the table.
    expect(await countRows('tx_probe')).toBe(1);
  });

  it('reports a healthy connection with a measured round trip', async () => {
    const health = await database?.checkHealth();

    expect(health?.ok).toBe(true);
    expect(health?.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('reports unhealthy when the server is unreachable, without throwing', async () => {
    const unreachable = new Database(
      {
        connectionString: 'postgres://aptos:aptos@127.0.0.1:1/aptos_p2',
        applicationName: 'aptos-p2-pos-ledger:test-unreachable',
        maxConnections: 1,
        connectionTimeoutMs: 1_000,
        idleTimeoutMs: 1_000,
        statementTimeoutMs: 1_000,
      },
      logger,
    );

    try {
      const health = await unreachable.checkHealth();

      expect(health.ok).toBe(false);
      expect(health.error).toBeInstanceOf(Error);
    } finally {
      await unreachable.close();
    }
  });

  it('applies each pending migration once and reports it as already applied afterwards', async () => {
    const directory = await createMigrationDirectory({
      '20260101000000_create_alpha.sql':
        'CREATE TABLE alpha (id integer PRIMARY KEY);\nINSERT INTO alpha (id) VALUES (1);\n',
    });

    const first = await runMigrations(database!.pool, directory, logger);

    expect(first.discovered).toBe(1);
    expect(first.applied.map((migration) => migration.version)).toEqual(['20260101000000']);
    expect(first.alreadyApplied).toEqual([]);
    expect(await countRows('alpha')).toBe(1);

    const second = await runMigrations(database!.pool, directory, logger);

    expect(second.applied).toEqual([]);
    expect(second.alreadyApplied).toEqual(['20260101000000']);
    // A second run must not re-execute the INSERT: the migration table is what prevents it.
    expect(await countRows('alpha')).toBe(1);

    const history = await database!.pool.query<{ checksum: string }>(
      'SELECT checksum FROM schema_migrations WHERE version = $1',
      ['20260101000000'],
    );

    expect(history.rowCount).toBe(1);
    expect(history.rows[0]?.checksum).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuses to run when an applied migration file has changed', async () => {
    const rewritten = await createMigrationDirectory({
      '20260101000000_create_alpha.sql': 'CREATE TABLE alpha (id bigint PRIMARY KEY);\n',
    });

    const failure = await runMigrations(database!.pool, rewritten, logger).catch(
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(MigrationError);
    expect((failure as MigrationError).code).toBe('MIGRATION_CHECKSUM_MISMATCH');
  });

  it('rolls back a failing migration and records nothing for it', async () => {
    const directory = await createMigrationDirectory({
      '20260201000000_create_broken.sql':
        'CREATE TABLE broken_widget (id integer);\nSELECT 1 / 0;\n',
    });

    const failure = await runMigrations(database!.pool, directory, logger).catch(
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(MigrationError);
    expect((failure as MigrationError).code).toBe('MIGRATION_FAILED');

    const table = await database!.pool.query<{ name: string | null }>(
      `SELECT to_regclass('public.broken_widget')::text AS name`,
    );
    expect(table.rows[0]?.name).toBeNull();

    const recorded = await database!.pool.query(
      'SELECT 1 FROM schema_migrations WHERE version = $1',
      ['20260201000000'],
    );
    expect(recorded.rowCount).toBe(0);
  });
});
