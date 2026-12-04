import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { checksumOf, loadMigrationFiles, MigrationError } from './migrations.js';

const createdDirectories: string[] = [];

async function createMigrationDirectory(files: Record<string, string>): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aptos-p2-migrations-'));
  createdDirectories.push(directory);

  for (const [fileName, sql] of Object.entries(files)) {
    await writeFile(join(directory, fileName), sql, 'utf8');
  }

  return directory;
}

async function loadError(directory: string): Promise<MigrationError> {
  const failure = await loadMigrationFiles(directory).catch((error: unknown) => error);

  if (!(failure instanceof MigrationError)) {
    throw new Error(`expected a MigrationError, received ${String(failure)}`);
  }

  return failure;
}

afterEach(async () => {
  await Promise.all(
    createdDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('loadMigrationFiles', () => {
  it('orders migrations by timestamp rather than by directory order', async () => {
    const directory = await createMigrationDirectory({
      '20260304000000_third.sql': 'SELECT 3;',
      '20260101000000_first.sql': 'SELECT 1;',
      '20260203000000_second.sql': 'SELECT 2;',
    });

    const files = await loadMigrationFiles(directory);

    expect(files.map((file) => file.version)).toEqual([
      '20260101000000',
      '20260203000000',
      '20260304000000',
    ]);
    expect(files.map((file) => file.description)).toEqual(['first', 'second', 'third']);
  });

  it('ignores files that are not SQL migrations', async () => {
    const directory = await createMigrationDirectory({
      '20260101000000_create_widgets.sql': 'CREATE TABLE widgets (id integer);',
      'README.md': '# notes',
      '.gitkeep': '',
    });

    const files = await loadMigrationFiles(directory);

    expect(files).toHaveLength(1);
  });

  it('rejects a SQL file whose name is not timestamped', async () => {
    const directory = await createMigrationDirectory({ 'create_widgets.sql': 'SELECT 1;' });
    const error = await loadError(directory);

    expect(error.code).toBe('MIGRATION_FILE_NAME_INVALID');
    expect(error.message).toContain('create_widgets.sql');
  });

  it('rejects two migrations sharing one version', async () => {
    const directory = await createMigrationDirectory({
      '20260101000000_first.sql': 'SELECT 1;',
      '20260101000000_second.sql': 'SELECT 2;',
    });
    const error = await loadError(directory);

    expect(error.code).toBe('MIGRATION_VERSION_DUPLICATE');
    expect(error.message).toContain('20260101000000');
  });

  it('reports a directory that cannot be read', async () => {
    const error = await loadError(join(tmpdir(), 'aptos-p2-migrations-does-not-exist'));

    expect(error.code).toBe('MIGRATION_DIRECTORY_UNREADABLE');
  });

  it('treats CRLF and LF checkouts of one migration as the same file', async () => {
    const unix = await createMigrationDirectory({
      '20260101000000_create_widgets.sql': 'CREATE TABLE widgets (\n  id integer\n);\n',
    });
    const windows = await createMigrationDirectory({
      '20260101000000_create_widgets.sql': 'CREATE TABLE widgets (\r\n  id integer\r\n);\r\n',
    });

    const [unixFile] = await loadMigrationFiles(unix);
    const [windowsFile] = await loadMigrationFiles(windows);

    // A Windows checkout must not look like an edited migration, because applied checksums are
    // compared on every run.
    expect(windowsFile?.checksum).toBe(unixFile?.checksum);
  });
});

describe('checksumOf', () => {
  it('returns a 64 character SHA-256 hex digest', () => {
    expect(checksumOf('SELECT 1;')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is stable for identical SQL and different for changed SQL', () => {
    expect(checksumOf('SELECT 1;')).toBe(checksumOf('SELECT 1;'));
    expect(checksumOf('SELECT 1;')).not.toBe(checksumOf('SELECT 2;'));
  });
});
