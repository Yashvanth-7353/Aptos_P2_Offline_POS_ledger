import { AppError } from '../../../shared/errors/app-error.js';

/**
 * Bounded exponential backoff with jitter.
 *
 * A terminal can be offline for six hours and then retry against a central API that is coming back
 * up. Fixed or unbounded retries either synchronise a fleet into one spike or grow past a useful
 * window. The delay therefore doubles per failure, is capped, and is jittered by an injected random
 * source so the fleet spreads out while tests stay deterministic.
 */

export interface RetryPolicyOptions {
  /** Delay before the second attempt; attempt 1's failure waits this long. */
  readonly baseDelayMs: number;
  /** Ceiling on the delay, applied after jitter, so a retry loop never stalls for hours. */
  readonly maxDelayMs: number;
  /** Fraction of the delay that jitter may add or remove, 0..1. */
  readonly jitterRatio: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicyOptions = {
  baseDelayMs: 1_000,
  maxDelayMs: 300_000,
  jitterRatio: 0.2,
};

/**
 * Delay after the given failed attempt (1-based), in whole milliseconds.
 *
 * With a deterministic random source the delay is exactly the jittered value; it is never 0, never
 * above `maxDelayMs`, and never below `maxDelayMs * (1 - jitterRatio)` once the cap is reached.
 */
export function retryDelayMs(
  attempt: number,
  random: () => number,
  policy: RetryPolicyOptions = DEFAULT_RETRY_POLICY,
): number {
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new AppError('VALIDATION_ERROR', 'Retry attempt must be a positive integer');
  }

  // `2 ** 30` caps the exponent long before the delay stops growing, so the arithmetic stays finite.
  const exponential = Math.min(
    policy.maxDelayMs,
    policy.baseDelayMs * 2 ** Math.min(attempt - 1, 30),
  );
  const jitter = exponential * policy.jitterRatio * (random() * 2 - 1);

  return Math.max(1, Math.min(policy.maxDelayMs, Math.round(exponential + jitter)));
}
