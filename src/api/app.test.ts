import { Writable } from 'node:stream';

import { describe, expect, it } from 'vitest';

import type { IngestionDependencies } from './app.js';
import type { ReportingRepository } from '../modules/reporting/application/reporting-repository.js';
import type { DatabaseHealth } from '../shared/db/database.js';
import { createLogger } from '../shared/logging/logger.js';
import { buildApp } from './app.js';
import type { AuthenticatedTerminal, TerminalAuthenticator } from './terminal-authenticator.js';

const TERMINAL: AuthenticatedTerminal = { terminalId: 'TERMINAL-A', storeId: 'STORE-1' };

const INGESTION: IngestionDependencies = {
  repository: {
    acceptBatch: () => Promise.reject(new Error('ingestion is not used in this suite')),
    getBatch: () => Promise.reject(new Error('ingestion is not used in this suite')),
    getEvent: () => Promise.reject(new Error('ingestion is not used in this suite')),
  },
  batchMaxEvents: 10,
  batchMaxBytes: 4_096,
};

const REPORTING: ReportingRepository = {
  getDailyTotals: () => Promise.reject(new Error('reporting is not used in this suite')),
  listAdjustments: () => Promise.reject(new Error('reporting is not used in this suite')),
};

function capturingLogger(): { logger: ReturnType<typeof createLogger>; output: string[] } {
  const output: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      output.push(chunk.toString('utf8'));
      callback();
    },
  });

  return {
    logger: createLogger({ level: 'info', environment: 'test' }, stream),
    output,
  };
}

function appWith(health: DatabaseHealth): {
  app: ReturnType<typeof buildApp>;
  output: string[];
} {
  const { logger, output } = capturingLogger();
  const authenticator: TerminalAuthenticator = {
    authenticate: () => Promise.resolve(TERMINAL),
  };

  return {
    app: buildApp({
      logger,
      authenticator,
      database: { checkHealth: () => Promise.resolve(health) },
      ingestion: INGESTION,
      reporting: REPORTING,
    }),
    output,
  };
}

describe('api app', () => {
  it('answers liveness without touching the database', async () => {
    const { app } = appWith({ ok: true, latencyMs: 1 });
    const response = await app.inject({ method: 'GET', url: '/health/live' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
    await app.close();
  });

  it('reports readiness when the database answers', async () => {
    const { app } = appWith({ ok: true, latencyMs: 3 });
    const response = await app.inject({ method: 'GET', url: '/health/ready' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ready', database: { latencyMs: 3 } });
    await app.close();
  });

  it('fails readiness with a stable code when the database is unavailable', async () => {
    const { app } = appWith({ ok: false, latencyMs: 0, error: new Error('ECONNREFUSED 5432') });
    const response = await app.inject({ method: 'GET', url: '/health/ready' });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      code: 'DATABASE_UNAVAILABLE',
      message: 'The service is temporarily unavailable',
    });
    expect(response.body).not.toContain('5432');
    await app.close();
  });

  it('assigns a server request ID and returns it', async () => {
    const { app } = appWith({ ok: true, latencyMs: 1 });
    const response = await app.inject({
      method: 'GET',
      url: '/health/live',
      headers: { 'x-request-id': 'caller-chosen' },
    });

    expect(response.headers['x-request-id']).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(response.headers['x-request-id']).not.toBe('caller-chosen');
    await app.close();
  });

  it('never writes the bearer token to the log', async () => {
    const { app, output } = appWith({ ok: true, latencyMs: 1 });

    await app.inject({
      method: 'GET',
      url: '/health/ready',
      headers: { authorization: 'Bearer super-secret-terminal-token' },
    });

    expect(output.length).toBeGreaterThan(0);
    expect(output.join('\n')).not.toContain('super-secret-terminal-token');
    await app.close();
  });
});
