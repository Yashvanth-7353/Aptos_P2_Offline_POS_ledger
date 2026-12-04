import type { FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';

import { AppError } from '../shared/errors/app-error.js';
import type { AuthenticatedTerminal, TerminalAuthenticator } from './terminal-authenticator.js';

/**
 * Private-route authentication.
 *
 * T016 has no private product route yet; ingestion and the reporting routes attach this preHandler
 * with `preHandler: requireTerminal(authenticator)`, so the check runs before any body is parsed or
 * any store is read. Health endpoints stay unauthenticated.
 */

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by `requireTerminal`; `null` on an unauthenticated route. */
    terminal: AuthenticatedTerminal | null;
  }
}

const BEARER_PATTERN = /^Bearer ([^\s]+)$/;

export function requireTerminal(authenticator: TerminalAuthenticator): preHandlerAsyncHookHandler {
  return async (request) => {
    const token = bearerTokenFrom(request.headers.authorization);

    if (token === undefined) {
      throw new AppError('UNAUTHENTICATED_TERMINAL', 'A terminal bearer credential is required');
    }

    const terminal = await authenticator.authenticate(token);
    request.terminal = terminal;

    // Reporting routes carry the store in the path. A terminal may only read its own store, even
    // when the token itself is valid.
    const routeStoreId = storeIdFromParams(request.params);

    if (routeStoreId !== undefined && routeStoreId !== terminal.storeId) {
      throw new AppError(
        'TERMINAL_NOT_AUTHORIZED_FOR_STORE',
        'The terminal is not authorized for this store',
      );
    }
  };
}

function bearerTokenFrom(header: string | undefined): string | undefined {
  if (typeof header !== 'string') {
    return undefined;
  }

  return BEARER_PATTERN.exec(header)?.[1];
}

function storeIdFromParams(params: unknown): string | undefined {
  if (typeof params !== 'object' || params === null) {
    return undefined;
  }

  const value: unknown = (params as Record<string, unknown>)['storeId'];

  return typeof value === 'string' ? value : undefined;
}

/** Exposed for a route that needs the authenticated terminal in a typed handler. */
export function authenticatedTerminal(request: FastifyRequest): AuthenticatedTerminal {
  const terminal = request.terminal;

  if (terminal === null) {
    // Reaching a private handler without the preHandler is a wiring bug, not a client error.
    throw new AppError('INTERNAL_ERROR', 'The route requires terminal authentication');
  }

  return terminal;
}
