import { describe, expect, it } from 'vitest';

import { loadConfig } from './config/app-config.js';
import { createLogger } from '../shared/logging/logger.js';
import { Database } from '../shared/db/database.js';
import { databaseSettingsFrom, openDatabase } from './database.js';

const config = loadConfig({
  DATABASE_URL: 'postgres://aptos:aptos@localhost:5432/aptos_p2',
  TERMINAL_TOKEN_SECRET: 'local-dev-terminal-token-secret-change-me',
  LEASE_HMAC_SECRET: 'local-dev-lease-hmac-secret-change-me-32',
});

describe('databaseSettingsFrom', () => {
  it('maps the validated configuration onto bounded pool settings', () => {
    expect(databaseSettingsFrom(config, 'api')).toEqual({
      connectionString: 'postgres://aptos:aptos@localhost:5432/aptos_p2',
      applicationName: 'aptos-p2-pos-ledger:api',
      maxConnections: 10,
      connectionTimeoutMs: 5_000,
      idleTimeoutMs: 30_000,
      statementTimeoutMs: 5_000,
    });
  });

  it('labels the pool with the process role so sessions are traceable', () => {
    expect(databaseSettingsFrom(config, 'worker').applicationName).toBe(
      'aptos-p2-pos-ledger:worker',
    );
    expect(databaseSettingsFrom(config, 'migrate').applicationName).toBe(
      'aptos-p2-pos-ledger:migrate',
    );
  });

  it('honours overridden pool bounds from the environment', () => {
    const bounded = loadConfig({
      DATABASE_URL: 'postgres://aptos:aptos@localhost:5432/aptos_p2',
      TERMINAL_TOKEN_SECRET: 'local-dev-terminal-token-secret-change-me',
      LEASE_HMAC_SECRET: 'local-dev-lease-hmac-secret-change-me-32',
      DATABASE_POOL_MAX: '3',
      DATABASE_STATEMENT_TIMEOUT_MS: '1500',
    });

    expect(databaseSettingsFrom(bounded, 'api')).toMatchObject({
      maxConnections: 3,
      statementTimeoutMs: 1_500,
    });
  });
});

describe('openDatabase', () => {
  it('creates a pool without connecting and closes it cleanly', async () => {
    const logger = createLogger({ level: 'silent', environment: 'test' });
    const database = openDatabase(config, logger, 'api');

    // No query is issued, so this proves pool construction and shutdown need no live server.
    await expect(database.close()).resolves.toBeUndefined();
    // Closing twice is safe: a signal handler and a finally block may both call it.
    await expect(database.close()).resolves.toBeUndefined();
  });

  it('rejects a pool bound below one connection', () => {
    const logger = createLogger({ level: 'silent', environment: 'test' });

    expect(
      () =>
        new Database(
          {
            connectionString: 'postgres://aptos:aptos@localhost:5432/aptos_p2',
            applicationName: 'aptos-p2-pos-ledger:test',
            maxConnections: 0,
            connectionTimeoutMs: 1_000,
            idleTimeoutMs: 1_000,
            statementTimeoutMs: 1_000,
          },
          logger,
        ),
    ).toThrow('maxConnections must be a positive integer');
  });
});
