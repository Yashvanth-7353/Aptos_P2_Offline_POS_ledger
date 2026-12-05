/**
 * Loyalty merge port (T026; ADR-016).
 *
 * `mergeOperation` takes only the operation event ID. The central side derives the customer,
 * replica, points and cumulative component from the stored event payload, so a caller cannot
 * attribute points to another customer or replica by supplying its own record.
 *
 * It is idempotent: the operation event ID is the identity, and merging the same component twice
 * leaves the result unchanged.
 */

export interface LoyaltyMergeResult {
  readonly customerId: string;
  readonly earnedTotal: string;
  readonly burnedTotal: string;
  readonly balancePoints: string;
  readonly hasDebt: boolean;
  readonly spendablePoints: string;
  /** `false` when this operation had already been merged. */
  readonly applied: boolean;
}

export interface LoyaltyRepository {
  mergeOperation(operationEventId: string): Promise<LoyaltyMergeResult>;
  getBalance(customerId: string): Promise<LoyaltyMergeResult>;
}
