import { describe, expect, it } from 'vitest';

import { AppError } from '../errors/app-error.js';
import { canonicalJson, hashCanonical, sha256Hex } from './canonical-json.js';

describe('canonicalJson', () => {
  it('is independent of object key insertion order', () => {
    const first = { saleReference: 'SALE-1', lines: [{ sku: 'A', quantity: '1' }], amount: '1250' };
    const second = {
      amount: '1250',
      lines: [{ quantity: '1', sku: 'A' }],
      saleReference: 'SALE-1',
    };

    expect(canonicalJson(first)).toBe(canonicalJson(second));
    expect(hashCanonical(first)).toBe(hashCanonical(second));
  });

  it('sorts nested object keys at every level', () => {
    expect(canonicalJson({ store: { b: 2, a: 1 }, eventId: 'e' })).toBe(
      '{"eventId":"e","store":{"a":1,"b":2}}',
    );
  });

  it('preserves array order, because it is meaningful', () => {
    expect(canonicalJson(['a', 'b'])).not.toBe(canonicalJson(['b', 'a']));
  });

  it('emits no whitespace and escapes strings as JSON', () => {
    expect(canonicalJson({ note: 'line\nbreak', id: 'a b' })).toBe(
      '{"id":"a b","note":"line\\nbreak"}',
    );
  });

  it('normalises negative zero so equal values hash equally', () => {
    expect(canonicalJson(-0)).toBe(canonicalJson(0));
    expect(canonicalJson({ value: -0 })).toBe('{"value":0}');
  });

  it('rejects values that JSON cannot represent exactly', () => {
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, 1n, undefined, () => undefined]) {
      expect(() => canonicalJson({ value })).toThrow(AppError);
    }
  });

  it('rejects a circular structure instead of overflowing the stack', () => {
    const circular: Record<string, unknown> = { id: 'a' };
    circular.self = circular;

    expect(() => canonicalJson(circular)).toThrow(/circular/);
  });
});

describe('sha256Hex', () => {
  it('returns the known digest for a fixed input', () => {
    // FIPS test vector: SHA-256("abc").
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('returns 64 lowercase hex characters and changes with the input', () => {
    expect(sha256Hex('a')).toMatch(/^[0-9a-f]{64}$/);
    expect(sha256Hex('a')).not.toBe(sha256Hex('b'));
  });
});
