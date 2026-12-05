import type { ApiApp } from './app.js';
import { authenticatedTerminal, requireTerminal } from './terminal-auth.js';
import type { TerminalAuthenticator } from './terminal-authenticator.js';
import type { ReportingRepository } from '../modules/reporting/application/reporting-repository.js';
import {
  parseAdjustmentsQuery,
  parseDailyTotalsQuery,
} from '../modules/reporting/domain/reporting-query.js';

/**
 * Reporting routes (`STACK.md` §6.4–§6.5).
 *
 * Both routes are terminal-authenticated and store-scoped: the query is built from the
 * authenticated terminal's store, never from the path alone, so a valid terminal cannot read
 * another store's figures. Nothing here writes.
 */

export interface ReportingRouteOptions {
  readonly repository: ReportingRepository;
  readonly authenticator: TerminalAuthenticator;
}

export function registerReportingRoutes(app: ApiApp, options: ReportingRouteOptions): void {
  const authenticate = requireTerminal(options.authenticator);

  app.get<{ Params: { storeId: string }; Querystring: Record<string, unknown> }>(
    '/api/v1/stores/:storeId/daily-totals',
    { preHandler: authenticate },
    async (request) => {
      const terminal = authenticatedTerminal(request);
      const query = parseDailyTotalsQuery(terminal.storeId, request.query);

      return options.repository.getDailyTotals(query);
    },
  );

  app.get<{ Params: { storeId: string }; Querystring: Record<string, unknown> }>(
    '/api/v1/stores/:storeId/adjustments',
    { preHandler: authenticate },
    async (request) => {
      const terminal = authenticatedTerminal(request);
      const query = parseAdjustmentsQuery(terminal.storeId, request.query);

      return options.repository.listAdjustments(query);
    },
  );
}
