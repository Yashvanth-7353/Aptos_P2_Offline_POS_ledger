import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AppError } from '../../../shared/errors/app-error.js';
import { hashPosEvent } from '../../../shared/events/pos-event.js';
import { LocalDatabase } from './local-database.js';
import { LocalEventStore, type LocalEventDraft } from './local-event-store.js';

const TERMINAL_A = 'TERMINAL-A';
const STORE = 'STORE-1';
const OCCURRED_AT = '2026-12-04T10:15:00.000Z';

let directory: string;
let database: LocalDatabase;
let store: LocalEventStore;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'aptos-simulator-'));
  database = new LocalDatabase({ path: databasePath() });
  store = new LocalEventStore(database);
});

afterEach(async () => {
  database.close();
  await rm(directory, { recursive: true, force: true });
});

function databasePath(): string {
  return join(directory, 'terminal.sqlite');
}

interface DraftOverrides {
  readonly eventId?: string;
  readonly terminalId?: string;
  readonly storeId?: string;
}

function saleDraft(
  overrides: DraftOverrides = {},
  amountMinor = '1250',
  lineAmountMinor = amountMinor,
): LocalEventDraft {
  return {
    eventId: overrides.eventId ?? randomUUID(),
    terminalId: overrides.terminalId ?? TERMINAL_A,
    storeId: overrides.storeId ?? STORE,
    schemaVersion: 1,
    eventType: 'sale',
    occurredAt: OCCURRED_AT,
    referenceEventId: null,
    customerId: null,
    giftCardId: null,
    currencyCode: 'USD',
    amountMinor,
    payload: {
      saleReference: 'SALE-1',
      lines: [{ saleLineId: 'L1', sku: 'SKU-1', quantity: '1', amountMinor: lineAmountMinor }],
    },
  };
}

function countRows(table: 'local_transactions' | 'event_outbox' | 'terminal_sequence'): number {
  const row = database.connection.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get() as {
    total: bigint | number;
  };

  return Number(row.total);
}

function userVersion(): number {
  const row = database.connection.prepare('PRAGMA user_version').get() as {
    user_version: bigint | number;
  };

  return Number(row.user_version);
}

describe('LocalEventStore', () => {
  it('persists the local transaction and its outbox row in one commit', () => {
    const record = store.recordEvent(saleDraft());

    expect(record.event.terminalSequence).toBe('1');
    expect(record.outboxStatus).toBe('PENDING');
    expect(record.payloadSha256).toBe(hashPosEvent(record.event));
    expect(countRows('local_transactions')).toBe(1);
    expect(countRows('event_outbox')).toBe(1);

    const outbox = database.connection
      .prepare('SELECT status, attempt_count FROM event_outbox WHERE event_id = ?')
      .get(record.event.eventId) as { status: string; attempt_count: bigint | number };

    expect(outbox.status).toBe('PENDING');
    expect(Number(outbox.attempt_count)).toBe(0);
  });

  it('leaves neither record nor a consumed sequence when the payload is rejected', () => {
    // The header no longer equals the line total, so validation fails after allocation.
    expect(() => store.recordEvent(saleDraft({}, '1200', '1250'))).toThrow(AppError);

    expect(countRows('local_transactions')).toBe(0);
    expect(countRows('event_outbox')).toBe(0);
    expect(countRows('terminal_sequence')).toBe(0);

    expect(store.recordEvent(saleDraft()).event.terminalSequence).toBe('1');
  });

  it('does not reuse an event identity or sequence after a restart', () => {
    const first = store.recordEvent(saleDraft());
    database.close();

    database = new LocalDatabase({ path: databasePath() });
    store = new LocalEventStore(database);

    const second = store.recordEvent(saleDraft());

    expect(first.event.terminalSequence).toBe('1');
    expect(second.event.terminalSequence).toBe('2');
    expect(second.event.eventId).not.toBe(first.event.eventId);
    expect(countRows('local_transactions')).toBe(2);

    const restored = database.connection
      .prepare('SELECT payload_sha256 FROM local_transactions WHERE event_id = ?')
      .get(first.event.eventId) as { payload_sha256: string };

    expect(restored.payload_sha256).toBe(first.payloadSha256);
  });

  it('returns the original identity and sequence when the same event is retried', () => {
    const draft = saleDraft();
    const first = store.recordEvent(draft);
    const retried = store.recordEvent(draft);

    expect(retried.event.eventId).toBe(first.event.eventId);
    expect(retried.event.terminalSequence).toBe(first.event.terminalSequence);
    expect(retried.payloadSha256).toBe(first.payloadSha256);
    expect(countRows('local_transactions')).toBe(1);
    expect(countRows('event_outbox')).toBe(1);
  });

  it('rejects different content under an existing event ID without overwriting it', () => {
    const draft = saleDraft();
    const first = store.recordEvent(draft);

    expect(() => store.recordEvent(saleDraft({ eventId: draft.eventId }, '500'))).toThrow(AppError);

    expect(countRows('local_transactions')).toBe(1);

    const stored = database.connection
      .prepare('SELECT payload_sha256, event_json FROM local_transactions WHERE event_id = ?')
      .get(first.event.eventId) as { payload_sha256: string; event_json: string };

    expect(stored.payload_sha256).toBe(first.payloadSha256);
    expect(stored.event_json).toContain('"amountMinor":"1250"');
  });

  it('rejects a retry that claims another terminal or store', () => {
    const draft = saleDraft();
    store.recordEvent(draft);

    for (const overrides of [
      { eventId: draft.eventId, terminalId: 'TERMINAL-B' },
      { eventId: draft.eventId, storeId: 'STORE-2' },
    ]) {
      expect(() => store.recordEvent(saleDraft(overrides))).toThrow(AppError);
    }

    expect(countRows('local_transactions')).toBe(1);
  });

  it('allocates an independent sequence per terminal', () => {
    const firstA = store.recordEvent(saleDraft());
    const secondA = store.recordEvent(saleDraft());
    const firstB = store.recordEvent(saleDraft({ terminalId: 'TERMINAL-B' }));

    expect([firstA, secondA].map((record) => record.event.terminalSequence)).toEqual(['1', '2']);
    expect(firstB.event.terminalSequence).toBe('1');
    expect(countRows('local_transactions')).toBe(3);
  });

  it('applies every migration to a fresh database exactly once', () => {
    expect(userVersion()).toBe(5);

    database.close();
    database = new LocalDatabase({ path: databasePath() });
    store = new LocalEventStore(database);

    expect(userVersion()).toBe(5);

    const tables = database.connection
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as { name: string }[];

    expect(tables.map((table) => table.name).sort()).toEqual([
      'event_outbox',
      'local_loyalty_components',
      'local_loyalty_operations',
      'local_transactions',
      'offline_leases',
      'terminal_sequence',
    ]);
  });

  it('stores lease state and rejects a non-positive or inverted lease', () => {
    const insert = database.connection.prepare(`
      INSERT INTO offline_leases (
        lease_id, gift_card_id, terminal_id, currency_code,
        authorized_minor, spent_minor, issued_at, expires_at, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    insert.run(
      'LEASE-1',
      'CARD-1',
      TERMINAL_A,
      'USD',
      '2500',
      '0',
      '2026-12-04T10:00:00.000Z',
      '2026-12-04T12:00:00.000Z',
      'ACTIVE',
    );

    expect(() =>
      insert.run(
        'LEASE-2',
        'CARD-1',
        TERMINAL_A,
        'USD',
        '0',
        '0',
        '2026-12-04T10:00:00.000Z',
        '2026-12-04T12:00:00.000Z',
        'ACTIVE',
      ),
    ).toThrow(/CHECK constraint failed/);

    // A malformed timestamp yields a NULL `julianday`, which a CHECK would otherwise accept.
    for (const malformed of ['not-a-timestamp', '2026-13-01T00:00:00.000Z']) {
      expect(() =>
        insert.run(
          'LEASE-BAD',
          'CARD-1',
          TERMINAL_A,
          'USD',
          '2500',
          '0',
          malformed,
          '2026-12-04T12:00:00.000Z',
          'ACTIVE',
        ),
      ).toThrow(/CHECK constraint failed/);
    }

    // 02:00+05:30 is 20:30Z on the previous day, so this lease has already expired.
    expect(() =>
      insert.run(
        'LEASE-3',
        'CARD-1',
        TERMINAL_A,
        'USD',
        '2500',
        '0',
        '2026-12-04T01:00:00.000Z',
        '2026-12-04T02:00:00+05:30',
        'ACTIVE',
      ),
    ).toThrow(/CHECK constraint failed/);
  });

  it('refuses a database written by a newer simulator', () => {
    const futurePath = join(directory, 'future.sqlite');
    const future = new Database(futurePath);
    future.pragma('user_version = 99');
    future.close();

    expect(() => new LocalDatabase({ path: futurePath })).toThrow(AppError);
  });
});
