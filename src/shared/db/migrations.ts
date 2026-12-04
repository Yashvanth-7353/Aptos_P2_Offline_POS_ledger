import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Logger } from 'pino';
import type { Pool, PoolClient } from 'pg';

/**
 * The single migration runner (STACK.md §1.1, ADR-018).
 *
 * Migrations are plain, timestamped SQL files. The runner applies each pending file in its own
 * transaction and records it in `schema_migrations`, so a database that has already been
 * migrated reports the files as applied instead of executing them again. An applied file is
 * immutable: its checksum is compared on every run, and any edit is refused.
 */

/** `YYYYMMDDHHMMSS_short_description.sql`; the description is lowercase snake case. */
const MIGRATION_FILE_PATTERN = /^(\d{14})_([a-z0-9]+(?:_[a-z0-9]+)*)\.sql$/;

/**
 * Arbitrary but fixed advisory-lock key. Two runners (an API replica and a deploy step, or two
 * developers) serialise on this key, so no migration is applied twice concurrently.
 */
export const MIGRATION_ADVISORY_LOCK_KEY = 8_675_309;

export const MIGRATION_HISTORY_TABLE = 'schema_migrations';

const CREATE_HISTORY_TABLE = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  checksum CHAR(64) NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  execution_ms INTEGER NOT NULL CHECK (execution_ms >= 0),
  applied_by TEXT NOT NULL DEFAULT current_user
);`;

export type MigrationErrorCode =
  | 'MIGRATION_DIRECTORY_UNREADABLE'
  | 'MIGRATION_FILE_NAME_INVALID'
  | 'MIGRATION_VERSION_DUPLICATE'
  | 'MIGRATION_CHECKSUM_MISMATCH'
  | 'MIGRATION_FAILED';

/** A migration problem that must stop the run and be reported to the operator. */
export class MigrationError extends Error {
  readonly code: MigrationErrorCode;

  constructor(code: MigrationErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'MigrationError';
    this.code = code;
  }
}

export interface MigrationFile {
  readonly version: string;
  readonly description: string;
  readonly fileName: string;
  readonly sql: string;
  readonly checksum: string;
}

export interface AppliedMigration {
  readonly version: string;
  readonly description: string;
  readonly executionMs: number;
}

export interface MigrationReport {
  /** Number of migration files discovered on disk. */
  readonly discovered: number;
  readonly applied: readonly AppliedMigration[];
  readonly alreadyApplied: readonly string[];
  /** Versions recorded in this database that no longer exist on disk (for example after a branch switch). */
  readonly unknownAppliedVersions: readonly string[];
}

/** SHA-256 of the normalised SQL, hex encoded; this is what makes an applied migration immutable. */
export function checksumOf(sql: string): string {
  return createHash('sha256').update(sql, 'utf8').digest('hex');
}

/**
 * Load, validate and order migration files.
 *
 * Line endings are normalised to LF before hashing and execution: `.gitattributes` stores LF, but
 * a Windows checkout can still produce CRLF, and that must not look like an edited migration.
 */
export async function loadMigrationFiles(directory: string): Promise<MigrationFile[]> {
  let entries;

  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    throw new MigrationError(
      'MIGRATION_DIRECTORY_UNREADABLE',
      `Cannot read migrations directory: ${directory}`,
      { cause: error },
    );
  }

  const files: MigrationFile[] = [];
  const fileNameByVersion = new Map<string, string>();

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.sql')) {
      continue;
    }

    const match = MIGRATION_FILE_PATTERN.exec(entry.name);

    if (match === null) {
      throw new MigrationError(
        'MIGRATION_FILE_NAME_INVALID',
        `Migration file "${entry.name}" must be named YYYYMMDDHHMMSS_short_description.sql`,
      );
    }

    const version = match[1];
    const description = match[2];

    if (version === undefined || description === undefined) {
      throw new MigrationError(
        'MIGRATION_FILE_NAME_INVALID',
        `Migration file "${entry.name}" must be named YYYYMMDDHHMMSS_short_description.sql`,
      );
    }

    const existing = fileNameByVersion.get(version);

    if (existing !== undefined) {
      throw new MigrationError(
        'MIGRATION_VERSION_DUPLICATE',
        `Migration version ${version} is used by both "${existing}" and "${entry.name}"`,
      );
    }

    fileNameByVersion.set(version, entry.name);

    const sql = normalizeLineEndings(await readFile(join(directory, entry.name), 'utf8'));

    files.push({
      version,
      description,
      fileName: entry.name,
      sql,
      checksum: checksumOf(sql),
    });
  }

  // Timestamp order is migration order; directory order is not meaningful on any filesystem.
  return files.sort((left, right) => left.version.localeCompare(right.version));
}

/**
 * Apply every pending migration, in version order, exactly once.
 *
 * @param pool Pool owned by the process; one client is checked out for the whole run so the
 *             advisory lock and the history table live in the same session.
 * @param directory Absolute path to the migrations directory.
 * @throws MigrationError when the directory, a file name, an applied checksum, or a migration
 *         statement is invalid. Nothing after a failing file is applied.
 */
export async function runMigrations(
  pool: Pool,
  directory: string,
  logger?: Logger,
): Promise<MigrationReport> {
  const files = await loadMigrationFiles(directory);
  const client = await pool.connect();

  try {
    // Session-scoped lock: released explicitly below and automatically if the connection drops.
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);

    try {
      const previousStatementTimeout = await currentSetting(client, 'statement_timeout');
      // DDL is developer-controlled and can legitimately take longer than the application's
      // statement timeout, so the run disables that cap and restores it afterwards.
      await client.query('SELECT set_config($1, $2, false)', ['statement_timeout', '0']);

      try {
        return await applyPendingMigrations(client, files, logger);
      } finally {
        await setStatementTimeout(client, previousStatementTimeout, logger);
      }
    } finally {
      await unlock(client, logger);
    }
  } finally {
    client.release();
  }
}

async function applyPendingMigrations(
  client: PoolClient,
  files: readonly MigrationFile[],
  logger: Logger | undefined,
): Promise<MigrationReport> {
  await client.query(CREATE_HISTORY_TABLE);

  const history = await client.query<{ version: string; checksum: string }>(
    'SELECT version, checksum FROM schema_migrations ORDER BY version',
  );

  const fileByVersion = new Map(files.map((file) => [file.version, file]));

  // Verify immutability before applying anything: a mismatched file is a broken deployment, not
  // a file to skip, because the database no longer matches the source tree.
  for (const applied of history.rows) {
    const file = fileByVersion.get(applied.version);

    if (file !== undefined && file.checksum !== applied.checksum) {
      throw new MigrationError(
        'MIGRATION_CHECKSUM_MISMATCH',
        `Migration "${file.fileName}" changed after it was applied; add a new migration instead of editing an applied one`,
      );
    }
  }

  const appliedVersions = new Set(history.rows.map((row) => row.version));
  const applied: AppliedMigration[] = [];

  for (const file of files) {
    if (appliedVersions.has(file.version)) {
      continue;
    }

    const startedAt = performance.now();
    await client.query('BEGIN');

    try {
      await client.query(file.sql);

      const executionMs = Math.max(0, Math.round(performance.now() - startedAt));
      await client.query(
        `INSERT INTO schema_migrations (version, name, checksum, execution_ms)
         VALUES ($1, $2, $3, $4)`,
        [file.version, file.description, file.checksum, executionMs],
      );
      await client.query('COMMIT');

      applied.push({ version: file.version, description: file.description, executionMs });
      logger?.info(
        { version: file.version, file: file.fileName, executionMs },
        'applied migration',
      );
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        logger?.error(
          { err: rollbackError, version: file.version },
          'failed to roll back migration transaction; original error preserved',
        );
      }

      throw new MigrationError(
        'MIGRATION_FAILED',
        `Migration "${file.fileName}" failed: ${messageOf(error)}`,
        { cause: error },
      );
    }
  }

  return {
    discovered: files.length,
    applied,
    alreadyApplied: files
      .filter((file) => appliedVersions.has(file.version))
      .map((file) => file.version),
    unknownAppliedVersions: history.rows
      .filter((row) => !fileByVersion.has(row.version))
      .map((row) => row.version),
  };
}

function normalizeLineEndings(sql: string): string {
  return sql.replaceAll('\r\n', '\n');
}

async function currentSetting(client: PoolClient, name: string): Promise<string> {
  const result = await client.query<{ value: string }>('SELECT current_setting($1) AS value', [
    name,
  ]);

  return result.rows[0]?.value ?? '0';
}

async function setStatementTimeout(
  client: PoolClient,
  value: string,
  logger: Logger | undefined,
): Promise<void> {
  try {
    // `set_config` takes the value as a parameter, so the server-returned interval string is
    // never interpolated into SQL text.
    await client.query('SELECT set_config($1, $2, false)', ['statement_timeout', value]);
  } catch (error) {
    logger?.warn({ err: error }, 'could not restore statement_timeout on the migration session');
  }
}

async function unlock(client: PoolClient, logger: Logger | undefined): Promise<void> {
  try {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);
  } catch (error) {
    logger?.warn({ err: error }, 'could not release the migration advisory lock');
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
