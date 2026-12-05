import type { LeaseClaim } from '../domain/lease-claim.js';

/**
 * Offline lease allocation and claim verification (T024; `STACK.md` §6.6, ADR-015).
 *
 * Allocation is a database transaction against the card row; verification combines the HMAC
 * signature with the lease's stored status and fencing epoch, so a fenced or rewritten lease cannot
 * be presented as current.
 */

export interface AllocateLeaseCommand {
  readonly cardId: string;
  readonly storeId: string;
  readonly terminalId: string;
  readonly currencyCode: string;
  readonly requestedAmountMinor: bigint;
}

export interface LeaseAllocation {
  readonly leaseId: string;
  readonly cardId: string;
  readonly storeId: string;
  readonly terminalId: string;
  readonly currencyCode: string;
  readonly authorizedMinor: string;
  readonly fencingEpoch: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
  /** The signed token for the terminal; never logged or persisted in plaintext. */
  readonly token: string;
  readonly tokenSha256: string;
}

export interface GiftCardLeaseRepository {
  allocate(command: AllocateLeaseCommand): Promise<LeaseAllocation>;
  /** Verify a presented token against its signature, expiry and the stored lease. */
  verifyClaim(token: string, now?: Date): Promise<LeaseClaim>;
}
