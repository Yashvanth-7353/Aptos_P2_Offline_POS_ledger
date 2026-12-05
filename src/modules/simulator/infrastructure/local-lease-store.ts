import { AppError } from '../../../shared/errors/app-error.js';
import type { LocalDatabase } from './local-database.js';

/**
 * Terminal-local copy of a signed offline lease (T025).
 *
 * The terminal must be able to decide whether a redemption is allowed while it has no network. It
 * stores the claim facts it was given, tracks spend against the authorized cap, and never treats a
 * closed or fenced lease as spendable. The database is the durability boundary: this state survives
 * a restart because it lives in the same SQLite file as the events.
 */

export interface LocalLease {
  readonly leaseId: string;
  readonly giftCardId: string;
  readonly terminalId: string;
  readonly currencyCode: string;
  readonly authorizedMinor: bigint;
  readonly spentMinor: bigint;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly status: 'ACTIVE' | 'CLOSED' | 'FENCED';
}

export interface LocalLeaseInput {
  readonly leaseId: string;
  readonly giftCardId: string;
  readonly terminalId: string;
  readonly currencyCode: string;
  readonly authorizedMinor: bigint;
  readonly issuedAt: string;
  readonly expiresAt: string;
}

const SELECT_LEASE_SQL = `
  SELECT lease_id, gift_card_id, terminal_id, currency_code, authorized_minor, spent_minor,
         issued_at, expires_at, status
    FROM offline_leases
   WHERE lease_id = ?
`;

const INSERT_LEASE_SQL = `
  INSERT INTO offline_leases (
    lease_id, gift_card_id, terminal_id, currency_code, authorized_minor, spent_minor,
    issued_at, expires_at, status
  ) VALUES (?, ?, ?, ?, ?, '0', ?, ?, 'ACTIVE')
  ON CONFLICT (lease_id) DO NOTHING
`;

const ADD_SPEND_SQL = `
  UPDATE offline_leases
     SET spent_minor = ?
   WHERE lease_id = ? AND status = 'ACTIVE'
`;

const MARK_CLOSED_SQL = `
  UPDATE offline_leases
     SET status = ?
   WHERE lease_id = ?
`;

interface LeaseRow {
  readonly lease_id: string;
  readonly gift_card_id: string;
  readonly terminal_id: string;
  readonly currency_code: string;
  readonly authorized_minor: string;
  readonly spent_minor: string;
  readonly issued_at: string;
  readonly expires_at: string;
  readonly status: 'ACTIVE' | 'CLOSED' | 'FENCED';
}

export class LocalLeaseStore {
  readonly #database: LocalDatabase;

  constructor(database: LocalDatabase) {
    this.#database = database;
  }

  /** Persist an allocated lease. Re-recording the same lease is a no-op; a changed one conflicts. */
  saveLease(lease: LocalLeaseInput): LocalLease {
    const existing = this.get(lease.leaseId);

    if (existing !== undefined) {
      const same =
        existing.giftCardId === lease.giftCardId &&
        existing.terminalId === lease.terminalId &&
        existing.currencyCode === lease.currencyCode &&
        existing.authorizedMinor === lease.authorizedMinor &&
        existing.issuedAt === lease.issuedAt &&
        existing.expiresAt === lease.expiresAt;

      if (!same) {
        throw new AppError(
          'EVENT_ID_PAYLOAD_CONFLICT',
          `Lease ${lease.leaseId} is already stored with different content`,
        );
      }

      return existing;
    }

    this.#database.connection
      .prepare(INSERT_LEASE_SQL)
      .run(
        lease.leaseId,
        lease.giftCardId,
        lease.terminalId,
        lease.currencyCode,
        lease.authorizedMinor.toString(),
        lease.issuedAt,
        lease.expiresAt,
      );

    const stored = this.get(lease.leaseId);

    if (stored === undefined) {
      throw new AppError('INTERNAL_ERROR', `Lease ${lease.leaseId} could not be stored locally`);
    }

    return stored;
  }

  get(leaseId: string): LocalLease | undefined {
    const row = this.#database.connection.prepare(SELECT_LEASE_SQL).get(leaseId) as
      LeaseRow | undefined;

    if (row === undefined) {
      return undefined;
    }

    return {
      leaseId: row.lease_id,
      giftCardId: row.gift_card_id,
      terminalId: row.terminal_id,
      currencyCode: row.currency_code,
      authorizedMinor: BigInt(row.authorized_minor),
      spentMinor: BigInt(row.spent_minor),
      issuedAt: row.issued_at,
      expiresAt: row.expires_at,
      status: row.status,
    };
  }

  /** Record spend against an ACTIVE lease. The caller must hold the local transaction. */
  addSpend(leaseId: string, newSpentMinor: bigint): void {
    const result = this.#database.connection
      .prepare(ADD_SPEND_SQL)
      .run(newSpentMinor.toString(), leaseId);

    if (result.changes !== 1) {
      throw new AppError('LEASE_ALREADY_CLOSED', `Lease ${leaseId} is not spendable`);
    }
  }

  markClosed(leaseId: string, status: 'CLOSED' | 'FENCED'): void {
    this.#database.connection.prepare(MARK_CLOSED_SQL).run(status, leaseId);
  }
}
