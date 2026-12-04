import { describe, expect, it } from 'vitest';

import { AppError } from '../../../shared/errors/app-error.js';
import { DEFAULT_RETRY_POLICY, retryDelayMs } from './retry-policy.js';

const middle = (): number => 0.5;
const minimum = (): number => 0;
const maximum = (): number => 1;

describe('retryDelayMs', () => {
  it('doubles the delay per failed attempt', () => {
    const delays = [1, 2, 3, 4].map((attempt) => retryDelayMs(attempt, middle));

    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000]);
  });

  it('caps the delay at the configured maximum', () => {
    const delays = [10, 20, 40].map((attempt) => retryDelayMs(attempt, middle));

    expect(delays.every((delay) => delay === DEFAULT_RETRY_POLICY.maxDelayMs)).toBe(true);
  });

  it('keeps jitter within the configured fraction and under the cap', () => {
    const low = retryDelayMs(4, minimum);
    const high = retryDelayMs(4, maximum);
    const cappedLow = retryDelayMs(20, minimum);
    const cappedHigh = retryDelayMs(20, maximum);

    expect(low).toBe(6_400);
    expect(high).toBe(9_600);
    expect(cappedLow).toBe(240_000);
    expect(cappedHigh).toBe(DEFAULT_RETRY_POLICY.maxDelayMs);
  });

  it('never returns a delay below one millisecond', () => {
    const policy = { baseDelayMs: 1, maxDelayMs: 10, jitterRatio: 1 };

    expect(retryDelayMs(1, minimum, policy)).toBe(1);
  });

  it('rejects an attempt that is not a positive integer', () => {
    for (const attempt of [0, -1, 1.5, Number.NaN]) {
      expect(() => retryDelayMs(attempt, middle)).toThrow(AppError);
    }
  });
});
