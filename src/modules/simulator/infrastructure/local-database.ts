import Database from 'better-sqlite3';

import { AppError } from '../../../shared/errors/app-error.js';
import { LOCAL_MIGRATIONS } from './local-migrations.js';

/**
 * The simulator's terminal-local database.
 *
 * The task models a terminal that loses connectivity for up to six hours, so the local file is the
 * durability boundary: a locally committed sale must still be there after a crash or restart, and an
 * upload must never be acknowledged from memory alone. `synchronous = FULL` trades write latency for
 * the guarantee that a committed page survives power loss, and WAL keeps readers off the writer.
 */

export interface LocalDatabaseOptions {
  /** SQLite file path. Callers choose it; this class never invents a location. */
  readonly path: string;
  /** Injectable clock so tests and reports can be deterministic. */
  readonly now?: () => Date;
}

export class LocalDatabase {
  readonly #db: Database.Database;
  readonly #now: () => Date;

  constructor(options: LocalDatabaseOptions) {
    this.#db = new Database(options.path);
    this.#now = options.now ?? (() => new Date());

    try {
      this.#db.pragma('journal_mode = WAL');
      // SQLite would silently accept a foreign key that points nowhere; the central schema rejects it.
      this.#db.pragma('foreign_keys = ON');
      this.#db.pragma('synchronous = FULL');
      this.#db.pragma('busy_timeout = 5000');
      // Integer columns are read back as bigint so minor units never pass through a JS number.
      this.#db.defaultSafeIntegers(true);

      applyMigrations(this.#db);
    } catch (error) {
      // A refused migration or a newer schema must not leave the file locked for the rest of the
      // process (on Windows an open handle even blocks deleting the test database).
      this.#db.close();
      throw error;
    }
  }

  /** Raw handle for this module's statements and the integrating tests. */
  get connection(): Database.Database {
    return this.#db;
  }

  get now(): Date {
    return this.#now();
  }

  /** One immediate transaction: the local transaction and its outbox row commit or roll back together. */
  runInTransaction<T>(work: () => T): T {
    return this.#db.transaction(work).immediate();
  }

  close(): void {
    this.#db.close();
  }
}

/** Apply every pending migration once, each inside its own transaction with its version marker. */
function applyMigrations(db: Database.Database): void {
  assertContiguousVersions();

  const current = readUserVersion(db);
  const latest = LOCAL_MIGRATIONS.length;

  if (current > latest) {
    throw new AppError(
      'VALIDATION_ERROR',
      `Local database schema version ${current} is newer than this simulator (${latest})`,
    );
  }

  for (const migration of LOCAL_MIGRATIONS) {
    if (migration.version <= current) {
      continue;
    }

    db.transaction(() => {
      db.exec(migration.sql);
      // User version is a literal built from an integer constant, never from caller input.
      db.pragma(`user_version = ${migration.version}`);
    }).immediate();
  }
}

function assertContiguousVersions(): void {
  LOCAL_MIGRATIONS.forEach((migration, index) => {
    if (migration.version !== index + 1) {
      throw new AppError(
        'INTERNAL_ERROR',
        `Local migrations must be numbered 1..n in order; found ${migration.version} at position ${index + 1}`,
      );
    }
  });
}

function readUserVersion(db: Database.Database): number {
  const row = db.prepare('PRAGMA user_version').get() as
    { user_version: number | bigint } | undefined;

  return row === undefined ? 0 : Number(row.user_version);
}
