import { describe, expect, it } from 'vitest';

import { ConfigurationError, loadConfig } from './app-config.js';

const validEnvironment = {
  DATABASE_URL: 'postgres://aptos:aptos@localhost:5432/aptos_p2',
  TERMINAL_TOKEN_SECRET: 'local-dev-terminal-token-secret-change-me',
  LEASE_HMAC_SECRET: 'local-dev-lease-hmac-secret-change-me-32',
} satisfies NodeJS.ProcessEnv;

function issuesOf(source: NodeJS.ProcessEnv): readonly string[] {
  try {
    loadConfig(source);
  } catch (error) {
    if (error instanceof ConfigurationError) {
      return error.issues;
    }
    throw error;
  }

  throw new Error('expected loadConfig to reject this environment');
}

describe('loadConfig', () => {
  it('applies the documented defaults when only required variables are present', () => {
    expect(loadConfig(validEnvironment)).toEqual({
      nodeEnv: 'development',
      logLevel: 'info',
      databaseUrl: 'postgres://aptos:aptos@localhost:5432/aptos_p2',
      databasePoolMax: 10,
      databaseStatementTimeoutMs: 5_000,
      apiHost: '0.0.0.0',
      apiPort: 3001,
      terminalTokenSecret: 'local-dev-terminal-token-secret-change-me',
      leaseHmacSecret: 'local-dev-lease-hmac-secret-change-me-32',
      batchMaxEvents: 500,
      batchMaxBytes: 1_048_576,
    });
  });

  it('maps SCREAMING_CASE variables to camelCase configuration values', () => {
    const config = loadConfig({
      ...validEnvironment,
      NODE_ENV: 'production',
      LOG_LEVEL: 'warn',
      API_HOST: '127.0.0.1',
      API_PORT: '8080',
      DATABASE_POOL_MAX: '4',
      DATABASE_STATEMENT_TIMEOUT_MS: '2000',
      BATCH_MAX_EVENTS: '250',
      BATCH_MAX_BYTES: '2048',
    });

    expect(config).toMatchObject({
      nodeEnv: 'production',
      logLevel: 'warn',
      apiHost: '127.0.0.1',
      apiPort: 8080,
      databasePoolMax: 4,
      databaseStatementTimeoutMs: 2_000,
      batchMaxEvents: 250,
      batchMaxBytes: 2048,
    });
  });

  it('returns a frozen object so configuration cannot drift after startup', () => {
    expect(Object.isFrozen(loadConfig(validEnvironment))).toBe(true);
  });

  it('reports every missing required variable by name at once', () => {
    const issues = issuesOf({});

    expect(issues).toEqual(
      expect.arrayContaining([
        expect.stringContaining('DATABASE_URL'),
        expect.stringContaining('TERMINAL_TOKEN_SECRET'),
        expect.stringContaining('LEASE_HMAC_SECRET'),
      ]),
    );
  });

  it('rejects a database URL that is not PostgreSQL', () => {
    expect(issuesOf({ ...validEnvironment, DATABASE_URL: 'mysql://localhost:3306/db' })).toEqual([
      'DATABASE_URL: must be a postgres:// or postgresql:// connection URL',
    ]);
  });

  it('rejects a malformed database URL', () => {
    expect(issuesOf({ ...validEnvironment, DATABASE_URL: 'not-a-url' })).toEqual([
      'DATABASE_URL: must be a postgres:// or postgresql:// connection URL',
    ]);
  });

  it('rejects an out-of-range API port', () => {
    expect(issuesOf({ ...validEnvironment, API_PORT: '70000' }).join()).toContain('API_PORT');
  });

  it('rejects a non-numeric API port', () => {
    expect(issuesOf({ ...validEnvironment, API_PORT: 'eighty' }).join()).toContain('API_PORT');
  });

  it('rejects an unknown log level and names the allowed values', () => {
    const issues = issuesOf({ ...validEnvironment, LOG_LEVEL: 'verbose' });

    expect(issues.join()).toContain('LOG_LEVEL');
    expect(issues.join()).toContain('fatal');
  });

  it('rejects secrets shorter than 32 characters without echoing them', () => {
    const weakSecret = 'too-short-secret';
    const issues = issuesOf({ ...validEnvironment, TERMINAL_TOKEN_SECRET: weakSecret });

    expect(issues.join()).toContain('TERMINAL_TOKEN_SECRET');
    expect(issues.join()).not.toContain(weakSecret);
  });

  it('rejects batch bounds outside the permitted range', () => {
    expect(issuesOf({ ...validEnvironment, BATCH_MAX_EVENTS: '0' }).join()).toContain(
      'BATCH_MAX_EVENTS',
    );
    expect(issuesOf({ ...validEnvironment, BATCH_MAX_BYTES: '999999999' }).join()).toContain(
      'BATCH_MAX_BYTES',
    );
  });

  it('rejects a pool size or statement timeout outside the permitted range', () => {
    expect(issuesOf({ ...validEnvironment, DATABASE_POOL_MAX: '0' }).join()).toContain(
      'DATABASE_POOL_MAX',
    );
    expect(
      issuesOf({ ...validEnvironment, DATABASE_STATEMENT_TIMEOUT_MS: '999999' }).join(),
    ).toContain('DATABASE_STATEMENT_TIMEOUT_MS');
  });

  it('throws a ConfigurationError whose message lists the issues', () => {
    expect(() => loadConfig({})).toThrow(ConfigurationError);
    expect(() => loadConfig({})).toThrow(/^Invalid environment configuration:\n {2}- /);
  });
});
