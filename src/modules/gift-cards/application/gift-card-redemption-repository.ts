/**
 * Online gift-card redemption port (T023; `STACK.md` §6.7).
 *
 * The command carries the source event the redemption is keyed by, so a retry after a lost
 * response is detected from durable state rather than from process memory.
 */

export type GiftCardRedemptionStatus =
  'PENDING_LEASE_CLOSE' | 'APPLIED' | 'REJECTED' | 'QUARANTINED';

export interface OnlineRedemptionCommand {
  readonly redemptionEventId: string;
  readonly cardId: string;
  readonly storeId: string;
  readonly terminalId: string;
  readonly currencyCode: string;
  readonly amountMinor: bigint;
}

export interface OnlineRedemptionReceipt {
  readonly cardId: string;
  readonly redemptionEventId: string;
  readonly status: GiftCardRedemptionStatus;
  readonly currencyCode: string;
  readonly amountMinor: string;
  /** The card balance after this transaction; on a duplicate, the current balance. */
  readonly remainingBalanceMinor: string;
  readonly appliedAt: string;
  /** `true` when the event had already been applied and this call wrote nothing. */
  readonly duplicate: boolean;
}

export interface GiftCardRedemptionRepository {
  redeem(command: OnlineRedemptionCommand): Promise<OnlineRedemptionReceipt>;
}
