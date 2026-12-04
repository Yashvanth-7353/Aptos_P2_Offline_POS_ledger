import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { AppError } from '../shared/errors/app-error.js';
import { sha256Hex } from '../shared/hashing/canonical-json.js';
import { createLogger } from '../shared/logging/logger.js';
import type { Database } from '../shared/db/database.js';
import {
  createScratchDatabase,
  databaseUrlFromEnvironment,
  describeDatabaseTarget,
  probePostgres,
  runRepositoryMigrations,
  type ScratchDatabase,
} from '../shared/db/testing/scratch-database.js';
import { PostgresTerminalAuthenticator } from './terminal-authenticator.js';

/**
 * Terminal authentication against real PostgreSQL.
 *
 * The acceptance rules are database behaviour (active status, stored hash, registered store), so a
 * mocked pool would prove nothing.
 */
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const logger = createLogger({ level: 'silent', environment: 'test' });
const TOKEN = 'dev-terminal-token-for-tests';

const probe = await probePostgres();

if (!probe.available) {
  console.warn(
    `PostgreSQL is not reachable at ${describeDatabaseTarget(databaseUrlFromEnvironment())}; skipping authenticator integration tests (${probe.reason ?? 'unknown reason'}). Start it with "docker compose up -d postgres".`,
  );
}

const describeWithDatabase = probe.available ? describe : describe.skip;

describeWithDatabase('PostgresTerminalAuthenticator', () => {
  let scratch: ScratchDatabase;
  let database: Database;
  let authenticator: PostgresTerminalAuthenticator;

  beforeAll(async () => {
    scratch = await createScratchDatabase(logger);
    database = scratch.database;
    await runRepositoryMigrations(database, logger);

    await database.pool.query(
      `INSERT INTO stores (store_id, name, timezone, currency_code, status)
       VALUES ('STORE-ACTIVE', 'Active store', 'America/New_York', 'USD', 'ACTIVE'),
              ('STORE-INACTIVE', 'Inactive store', 'America/New_York', 'USD', 'INACTIVE')`,
    );
    await database.pool.query(
      `INSERT INTO terminals (terminal_id, store_id, token_hash, status)
       VALUES ('TERMINAL-ACTIVE', 'STORE-ACTIVE', $1, 'ACTIVE'),
              ('TERMINAL-REVOKED', 'STORE-ACTIVE', $2, 'REVOKED'),
              ('TERMINAL-INACTIVE-STORE', 'STORE-INACTIVE', $3, 'ACTIVE')`,
      [sha256Hex(TOKEN), sha256Hex('revoked-token'), sha256Hex('inactive-store-token')],
    );

    authenticator = new PostgresTerminalAuthenticator(database);
  });

  afterAll(async () => {
    await scratch.drop();
  });

  it('resolves the terminal and its registered store from the token', async () => {
    await expect(authenticator.authenticate(TOKEN)).resolves.toEqual({
      terminalId: 'TERMINAL-ACTIVE',
      storeId: 'STORE-ACTIVE',
    });
  });

  it('stores only the token hash, never the token', async () => {
    const result = await database.pool.query<{ token_hash: string }>(
      `SELECT token_hash FROM terminals WHERE terminal_id = 'TERMINAL-ACTIVE'`,
    );

    expect(result.rows[0]?.token_hash).toBe(sha256Hex(TOKEN));
    expect(result.rows[0]?.token_hash).not.toBe(TOKEN);
  });

  it('rejects an unknown token', async () => {
    await expect(authenticator.authenticate('unknown-token')).rejects.toMatchObject({
      code: 'UNAUTHENTICATED_TERMINAL',
    });
  });

  it('rejects an empty token before querying', async () => {
    await expect(authenticator.authenticate('')).rejects.toMatchObject({
      code: 'UNAUTHENTICATED_TERMINAL',
    });
  });

  it('rejects a revoked terminal like an unknown one', async () => {
    await expect(authenticator.authenticate('revoked-token')).rejects.toMatchObject({
      code: 'UNAUTHENTICATED_TERMINAL',
    });
  });

  it('rejects a terminal whose store is inactive', async () => {
    await expect(authenticator.authenticate('inactive-store-token')).rejects.toMatchObject({
      code: 'TERMINAL_NOT_AUTHORIZED_FOR_STORE',
    });
  });

  it('does not echo the bearer token in an error', async () => {
    try {
      await authenticator.authenticate('unknown-token');
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).message).not.toContain('unknown-token');
    }
  });
});
