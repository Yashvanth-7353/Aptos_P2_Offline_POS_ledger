/**
 * Central lease reconciliation port (T025; `STACK.md` §6.8, ADR-015).
 *
 * A terminal reconciles only after it is back online: it presents its signed lease and the exact
 * redemption events it recorded. The application checks the claim, validates every event against
 * the stored payload, applies each debit once, closes the lease and releases whatever was unused.
 */

export interface LeaseRedemptionInput {
  readonly redemptionEventId: string;
  readonly amountMinor: bigint;
}

export interface ReconcileLeaseCommand {
  readonly leaseId: string;
  /** The signed token the terminal holds; never the claim fields on their own. */
  readonly token: string;
  readonly storeId: string;
  readonly terminalId: string;
  readonly redemptions: readonly LeaseRedemptionInput[];
}

export interface LeaseReconciliationResult {
  readonly leaseId: string;
  readonly status: 'CLOSED' | 'ALREADY_CLOSED';
  readonly appliedCount: number;
  readonly duplicateCount: number;
  readonly totalSpendMinor: string;
  readonly releasedAuthorityMinor: string;
  readonly remainingBalanceMinor: string;
  readonly overdrawn: boolean;
}

export interface LeaseReconciliationRepository {
  reconcile(command: ReconcileLeaseCommand): Promise<LeaseReconciliationResult>;
}
