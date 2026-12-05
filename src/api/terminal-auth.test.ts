import { describe, expect, it } from 'vitest';

import { AppError } from '../shared/errors/app-error.js';
import { createLogger } from '../shared/logging/logger.js';
import { buildApp } from './app.js';
import { requireTerminal } from './terminal-auth.js';
import type { AuthenticatedTerminal, TerminalAuthenticator } from './terminal-authenticator.js';

const TERMINAL: AuthenticatedTerminal = { terminalId: 'TERMINAL-A', storeId: 'STORE-1' };

function createApp(authenticate: (token: string) => Promise<AuthenticatedTerminal>) {
  const authenticator: TerminalAuthenticator = { authenticate };
  const app = buildApp({
    logger: createLogger({ level: 'silent', environment: 'test' }),
    authenticator,
    database: { checkHealth: () => Promise.resolve({ ok: true, latencyMs: 1 }) },
    ingestion: {
      repository: {
        acceptBatch: () => Promise.reject(new Error('ingestion is not used in this suite')),
        getBatch: () => Promise.reject(new Error('ingestion is not used in this suite')),
        getEvent: () => Promise.reject(new Error('ingestion is not used in this suite')),
      },
      batchMaxEvents: 10,
      batchMaxBytes: 4_096,
    },
    reporting: {
      getDailyTotals: () => Promise.reject(new Error('reporting is not used in this suite')),
      listAdjustments: () => Promise.reject(new Error('reporting is not used in this suite')),
    },
  });

  app.get(
    '/api/v1/stores/:storeId/private-probe',
    { preHandler: requireTerminal(authenticator) },
    (request) => {
      const terminal = request.terminal;

      if (terminal === null) {
        throw new AppError('INTERNAL_ERROR', 'The probe route is missing its preHandler');
      }

      return { terminalId: terminal.terminalId };
    },
  );

  return app;
}

describe('requireTerminal', () => {
  it('accepts a valid bearer credential and exposes the terminal', async () => {
    const app = createApp(() => Promise.resolve(TERMINAL));
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/stores/STORE-1/private-probe',
      headers: { authorization: 'Bearer valid-token' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ terminalId: 'TERMINAL-A' });
    await app.close();
  });

  it('rejects a missing or malformed credential before the handler runs', async () => {
    let called = false;
    const app = createApp(() => {
      called = true;
      return Promise.resolve(TERMINAL);
    });

    for (const headers of [
      {},
      { authorization: 'Basic dXNlcjpwYXNz' },
      { authorization: 'Bearer' },
    ]) {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/stores/STORE-1/private-probe',
        headers,
      });

      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({ code: 'UNAUTHENTICATED_TERMINAL' });
    }

    expect(called).toBe(false);
    await app.close();
  });

  it('rejects an unknown or revoked terminal through the authenticator', async () => {
    const app = createApp(() =>
      Promise.reject(
        new AppError('UNAUTHENTICATED_TERMINAL', 'The terminal credential is unknown or revoked'),
      ),
    );
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/stores/STORE-1/private-probe',
      headers: { authorization: 'Bearer revoked-token' },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'UNAUTHENTICATED_TERMINAL' });
    await app.close();
  });

  it('rejects a valid terminal reading another store', async () => {
    const app = createApp(() => Promise.resolve(TERMINAL));
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/stores/STORE-2/private-probe',
      headers: { authorization: 'Bearer valid-token' },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'TERMINAL_NOT_AUTHORIZED_FOR_STORE' });
    await app.close();
  });

  it('surfaces an inactive store as a 403 with its own code', async () => {
    const app = createApp(() =>
      Promise.reject(
        new AppError(
          'TERMINAL_NOT_AUTHORIZED_FOR_STORE',
          'The terminal is not authorized for its store',
        ),
      ),
    );
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/stores/STORE-1/private-probe',
      headers: { authorization: 'Bearer valid-token' },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'TERMINAL_NOT_AUTHORIZED_FOR_STORE' });
    await app.close();
  });
});
