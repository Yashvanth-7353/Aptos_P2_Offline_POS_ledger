import { AppError } from '../errors/app-error.js';

/**
 * Money: an exact integer amount in a single currency.
 *
 * Money is never a `number`. JavaScript numbers cannot represent every 64-bit minor-unit value, and
 * a single float rounding error in a ledger is permanent. The amount is always `bigint` minor units
 * (cents for USD), and the currency is explicit on every value, so cross-currency arithmetic is a
 * programming error rather than a silent sum.
 */

const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const DECIMAL_INTEGER_PATTERN = /^-?(?:0|[1-9]\d*)$/;

export class Money {
  readonly #amountMinor: bigint;
  readonly #currencyCode: string;

  private constructor(amountMinor: bigint, currencyCode: string) {
    this.#amountMinor = amountMinor;
    this.#currencyCode = currencyCode;
    Object.freeze(this);
  }

  /**
   * Build from a bigint. Accepts negative amounts because postings and adjustments are signed; POS
   * event amounts stay non-negative by their own schemas.
   */
  static of(amountMinor: bigint, currencyCode: string): Money {
    if (typeof amountMinor !== 'bigint') {
      throw new AppError('VALIDATION_ERROR', 'Money amount must be a bigint of minor units');
    }

    return new Money(amountMinor, assertCurrency(currencyCode));
  }

  /** Build from the decimal string used at JSON and database boundaries. */
  static parse(amountMinor: string, currencyCode: string): Money {
    if (typeof amountMinor !== 'string' || !DECIMAL_INTEGER_PATTERN.test(amountMinor)) {
      throw new AppError(
        'VALIDATION_ERROR',
        'amountMinor must be a decimal integer string of minor units',
      );
    }

    // "-0" is not a distinct value and would hash differently from "0" after normalisation.
    if (amountMinor === '-0') {
      throw new AppError('VALIDATION_ERROR', 'amountMinor must not be negative zero');
    }

    return Money.of(BigInt(amountMinor), currencyCode);
  }

  static zero(currencyCode: string): Money {
    return Money.of(0n, currencyCode);
  }

  get amountMinor(): bigint {
    return this.#amountMinor;
  }

  get currencyCode(): string {
    return this.#currencyCode;
  }

  add(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.#amountMinor + other.#amountMinor, this.#currencyCode);
  }

  subtract(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.#amountMinor - other.#amountMinor, this.#currencyCode);
  }

  negate(): Money {
    return new Money(-this.#amountMinor, this.#currencyCode);
  }

  abs(): Money {
    return new Money(
      this.#amountMinor < 0n ? -this.#amountMinor : this.#amountMinor,
      this.#currencyCode,
    );
  }

  compare(other: Money): -1 | 0 | 1 {
    this.assertSameCurrency(other);

    if (this.#amountMinor < other.#amountMinor) {
      return -1;
    }

    return this.#amountMinor > other.#amountMinor ? 1 : 0;
  }

  equals(other: Money): boolean {
    return this.#currencyCode === other.#currencyCode && this.#amountMinor === other.#amountMinor;
  }

  isZero(): boolean {
    return this.#amountMinor === 0n;
  }

  isNegative(): boolean {
    return this.#amountMinor < 0n;
  }

  isPositive(): boolean {
    return this.#amountMinor > 0n;
  }

  /** JSON form: decimal string first, currency second, both explicit. */
  toJSON(): { amountMinor: string; currencyCode: string } {
    return { amountMinor: this.#amountMinor.toString(), currencyCode: this.#currencyCode };
  }

  toString(): string {
    return `${this.#amountMinor.toString()} ${this.#currencyCode}`;
  }

  private assertSameCurrency(other: Money): void {
    if (this.#currencyCode !== other.#currencyCode) {
      throw new AppError(
        'BUSINESS_RULE_VIOLATION',
        `Cannot combine amounts in different currencies: ${this.#currencyCode} and ${other.#currencyCode}`,
      );
    }
  }
}

function assertCurrency(currencyCode: string): string {
  if (typeof currencyCode !== 'string' || !CURRENCY_PATTERN.test(currencyCode)) {
    throw new AppError(
      'VALIDATION_ERROR',
      'currencyCode must be a three-letter uppercase ISO 4217 code',
    );
  }

  return currencyCode;
}
