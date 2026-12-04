import type { IncomingMessage, ServerResponse } from 'node:http';

import Fastify, {
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyTypeProviderDefault,
  type RawServerDefault,
} from 'fastify';

import type { Database, DatabaseHealth } from '../shared/db/database.js';
import { AppError } from '../shared/errors/app-error.js';
import { newRequestId } from '../shared/logging/logger.js';
import { toErrorResponse } from './error-response.js';
import type { TerminalAuthenticator } from './terminal-authenticator.js';

/**
 * The HTTP adapter.
 *
 * Fastify is constructed here and nowhere else in the codebase. The application owns request IDs,
 * health endpoints and one error mapping; it never logs a bearer token, and it reports readiness as
 * unhealthy when the database cannot be reached (`STACK.md` §2.1, §8).
 */

/** The app is typed with the real Pino logger so request logging keeps its redaction config. */
export type ApiApp = FastifyInstance<
  RawServerDefault,
  IncomingMessage,
  ServerResponse<IncomingMessage>,
  FastifyBaseLogger,
  FastifyTypeProviderDefault
>;

export interface ApiDependencies {
  readonly logger: FastifyBaseLogger;
  /** Only what the health routes need, so tests can substitute a probe without a pool. */
  readonly database: Pick<Database, 'checkHealth'>;
  readonly authenticator: TerminalAuthenticator;
}

export function buildApp(dependencies: ApiDependencies): ApiApp {
  const app = Fastify({
    loggerInstance: dependencies.logger,
    // The server assigns the request ID. Accepting an inbound one would let a caller choose the
    // identifier that its own requests are logged and traced under.
    requestIdHeader: false,
    genReqId: () => newRequestId(),
  });

  app.decorateRequest('terminal', null);

  // The three-argument form is the callback hook. A two-argument hook that returns `undefined`
  // makes Fastify 5 wait for a promise forever; this form calls `done` explicitly.
  app.addHook('onRequest', (request, reply, done) => {
    reply.header('x-request-id', request.id);
    done();
  });

  app.get('/health/live', () => ({ status: 'ok' }));

  app.get('/health/ready', async (_request, reply) => {
    const health = await dependencies.database.checkHealth();

    if (!health.ok) {
      const response = toErrorResponse(
        new AppError('DATABASE_UNAVAILABLE', 'The database is unavailable'),
      );

      return reply.code(response.statusCode).send(response.body);
    }

    return { status: 'ready', database: { latencyMs: health.latencyMs } };
  });

  app.setErrorHandler((error, request, reply) => {
    const response = toErrorResponse(error, request.id);

    // The caller gets a stable code and no internals; the full error stays in the server log.
    if (response.statusCode >= 500) {
      request.log.error({ err: error }, 'request failed');
    }

    void reply.code(response.statusCode).send(response.body);
  });

  return app;
}

/** Only used by the type of `database` above; keeps the exported health shape explicit. */
export type { DatabaseHealth };
