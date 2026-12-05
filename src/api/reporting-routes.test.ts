import { describe, expect, it } from 'vitest';

import { createLogger } from '../shared/logging/logger.js';
import { buildApp } from './app.js';
import type {
  AdjustmentsView,
  DailyTotalsView,
  ReportingRepository,
} from '../modules/reporting/application/reporting-repository.js';
import type {
  AdjustmentsQuery,
  DailyTotalsQuery,
} from '../modules/reporting/domain/reporting-query.js';
import type { AuthenticatedTerminal } from './terminal-authenticator.js';

/**
 * HTTP contract tests for the reporting reads (`STACK.md` §6.4–§6.5).
 *
 * The repository is faked so these tests pin authentication, store scoping, filter validation and
 * response passthrough; the SQL and snapshot behaviour are covered by the PostgreSQL suite.
 */

const TERMINAL: AuthenticatedTerminal = { terminalId: 'TERMINAL-A', storeId: 'STORE-1' };

const DAILY_TOTALS: DailyTotalsView = {
  storeId: 'STORE-1',
  businessDay: '2026-12-01',
  status: 'CLOSED',
  closedAt: '2026-12-02T07:00:00.000Z',
  projectionGeneration: '018f0000-0000-7000-8000-000000000301',
  watermark: { partitionSequence: '3' },
  currencies: [
    {
      currencyCode: 'USD',
      salesMinor: '1250',
      returnsMinor: '0',
      voidsMinor: '0',
      adjustmentsMinor: '0',
      netSalesMinor: '1250',
    },
  ],
};

const ADJUSTMENTS: AdjustmentsView = {
  storeId: 'STORE-1',
  businessDay: '2026-12-02',
  projectionGeneration: '018f0000-0000-7000-8000-000000000301',
  watermark: { partitionSequence: '3' },
  adjustments: [],
  nextCursor: null,
};

class FakeReportingRepository implements ReportingRepository {
  readonly totalsQueries: DailyTotalsQuery[] = [];
  readonly adjustmentQueries: AdjustmentsQuery[] = [];

  getDailyTotals(query: DailyTotalsQuery): Promise<DailyTotalsView> {
    this.totalsQueries.push(query);
    return Promise.resolve(DAILY_TOTALS);
  }

  listAdjustments(query: AdjustmentsQuery): Promise<AdjustmentsView> {
    this.adjustmentQueries.push(query);
    return Promise.resolve(ADJUSTMENTS);
  }
}

function appWith(repository: ReportingRepository, terminal: AuthenticatedTerminal = TERMINAL) {
  return buildApp({
    logger: createLogger({ level: 'silent', environment: 'test' }),
    authenticator: { authenticate: () => Promise.resolve(terminal) },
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
    reporting: repository,
  });
}

function authorization(): Record<string, string> {
  return { authorization: 'Bearer terminal-token' };
}

describe('reporting routes', () => {
  it('serves daily totals for the authenticated terminal store', async () => {
    const repository = new FakeReportingRepository();
    const app = appWith(repository);

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/stores/STORE-1/daily-totals?businessDay=2026-12-01',
      headers: authorization(),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(DAILY_TOTALS);
    expect(repository.totalsQueries).toEqual([{ storeId: 'STORE-1', businessDay: '2026-12-01' }]);
    await app.close();
  });

  it('passes adjustment filters and the bounded page size to the repository', async () => {
    const repository = new FakeReportingRepository();
    const app = appWith(repository);

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/stores/STORE-1/adjustments?businessDay=2026-12-02&currencyCode=USD&reason=LATE_RETURN&limit=25&cursor=2',
      headers: authorization(),
    });

    expect(response.statusCode).toBe(200);
    expect(repository.adjustmentQueries[0]).toEqual({
      storeId: 'STORE-1',
      businessDay: '2026-12-02',
      currencyCode: 'USD',
      reason: 'LATE_RETURN',
      limit: 25,
      cursor: 2n,
    });
    await app.close();
  });

  it('rejects a missing or impossible business day before the repository is called', async () => {
    const repository = new FakeReportingRepository();
    const app = appWith(repository);

    for (const url of [
      '/api/v1/stores/STORE-1/daily-totals',
      '/api/v1/stores/STORE-1/daily-totals?businessDay=2026-02-30',
      '/api/v1/stores/STORE-1/adjustments?businessDay=yesterday',
      '/api/v1/stores/STORE-1/adjustments?businessDay=2026-12-02&reason=NOPE',
    ]) {
      const response = await app.inject({ method: 'GET', url, headers: authorization() });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: 'VALIDATION_ERROR' });
    }

    expect(repository.totalsQueries).toHaveLength(0);
    expect(repository.adjustmentQueries).toHaveLength(0);
    await app.close();
  });

  it('refuses another store and an unauthenticated caller without reading', async () => {
    const repository = new FakeReportingRepository();
    const app = appWith(repository);

    const otherStore = await app.inject({
      method: 'GET',
      url: '/api/v1/stores/STORE-2/daily-totals?businessDay=2026-12-01',
      headers: authorization(),
    });
    const unauthenticated = await app.inject({
      method: 'GET',
      url: '/api/v1/stores/STORE-1/adjustments?businessDay=2026-12-02',
    });

    expect(otherStore.statusCode).toBe(403);
    expect(otherStore.json()).toMatchObject({ code: 'TERMINAL_NOT_AUTHORIZED_FOR_STORE' });
    expect(unauthenticated.statusCode).toBe(401);
    expect(unauthenticated.json()).toMatchObject({ code: 'UNAUTHENTICATED_TERMINAL' });
    expect(repository.totalsQueries).toHaveLength(0);
    expect(repository.adjustmentQueries).toHaveLength(0);
    await app.close();
  });
});
