import { describe, expect, it } from 'vitest';

import { AppError } from '../errors/app-error.js';
import { Money } from './money.js';

const USD = 'USD';

describe('Money', () => {
  it('keeps minor units exact beyond the safe integer range', () => {
    const money = Money.parse('9007199254740993', USD);

    expect(money.amountMinor).toBe(9_007_199_254_740_993n);
    expect(typeof money.amountMinor).toBe('bigint');
    expect(money.toJSON()).toEqual({ amountMinor: '9007199254740993', currencyCode: 'USD' });
  });

  it('round-trips through JSON without precision loss', () => {
    const money = Money.parse('9007199254740993', USD);
    const restored = Money.parse(
      (JSON.parse(JSON.stringify(money)) as { amountMinor: string }).amountMinor,
      USD,
    );

    expect(restored.equals(money)).toBe(true);
  });

  it('rejects amounts that are not plain decimal integer strings', () => {
    for (const amount of ['12.50', '1e3', '+100', ' 100', '0100', '', '-0', 'NaN']) {
      expect(() => Money.parse(amount, USD)).toThrow(AppError);
    }
  });

  it('rejects a currency that is not three uppercase letters', () => {
    for (const currency of ['usd', 'US', 'USDX', '', 'U$D']) {
      expect(() => Money.of(100n, currency)).toThrow(AppError);
    }
  });

  it('adds and subtracts exactly, including negative results', () => {
    const balance = Money.parse('3000', USD);
    const spent = Money.parse('2000', USD);

    expect(balance.subtract(spent).toJSON()).toEqual({
      amountMinor: '1000',
      currencyCode: 'USD',
    });
    expect(spent.subtract(balance).toJSON()).toEqual({
      amountMinor: '-1000',
      currencyCode: 'USD',
    });
    expect(Money.of(1n, USD).add(Money.of(2n, USD)).amountMinor).toBe(3n);
  });

  it('refuses arithmetic across currencies', () => {
    const dollars = Money.parse('1000', 'USD');
    const euros = Money.parse('1000', 'EUR');

    expect(() => dollars.add(euros)).toThrow(AppError);
    expect(() => dollars.add(euros)).toThrow(/different currencies/);
    try {
      dollars.subtract(euros);
    } catch (error) {
      expect((error as AppError).code).toBe('BUSINESS_RULE_VIOLATION');
    }
  });

  it('compares only within one currency', () => {
    expect(Money.parse('1000', USD).compare(Money.parse('1000', USD))).toBe(0);
    expect(Money.parse('1000', USD).compare(Money.parse('1001', USD))).toBe(-1);
    expect(Money.parse('1001', USD).compare(Money.parse('1000', USD))).toBe(1);
    expect(() => Money.parse('1', USD).compare(Money.parse('1', 'EUR'))).toThrow(AppError);
  });

  it('reports sign and zero without arithmetic surprises', () => {
    expect(Money.zero(USD).isZero()).toBe(true);
    expect(Money.parse('-1', USD).isNegative()).toBe(true);
    expect(Money.parse('-1', USD).abs().amountMinor).toBe(1n);
    expect(Money.parse('1250', USD).negate().toJSON().amountMinor).toBe('-1250');
    expect(Money.parse('1250', USD).isPositive()).toBe(true);
  });

  it('is immutable once created', () => {
    expect(Object.isFrozen(Money.parse('100', USD))).toBe(true);
  });
});
