import type { LoyaltyOperation } from '../domain/pn-counter.js';

/**
 * Loyalty merge port (T026; ADR-016).
 *
 * `mergeOperation` is idempotent: the operation event ID is the identity, and merging the same
 * component twice leaves the result unchanged.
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
  mergeOperation(operation: LoyaltyOperation): Promise<LoyaltyMergeResult>;
  getBalance(customerId: string): Promise<LoyaltyMergeResult>;
}
