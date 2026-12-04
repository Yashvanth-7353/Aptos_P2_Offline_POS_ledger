import { describe, expect, it } from 'vitest';

import { parseSaleFacts } from './sale-payload.js';

const LINES = [{ saleLineId: 'L1', sku: 'ITEM-1', quantity: '1', amountMinor: '1250' }];

describe('parseSaleFacts', () => {
  it('accepts a balanced sale payload', () => {
    const facts = parseSaleFacts({ saleReference: 'SALE-1', lines: LINES }, '1250');

    expect(facts.saleReference).toBe('SALE-1');
    expect(facts.lines).toEqual(LINES);
  });

  it('rejects a payload whose lines do not add up to the header amount', () => {
    expect(() => parseSaleFacts({ saleReference: 'SALE-1', lines: LINES }, '1300')).toThrowError(
      expect.objectContaining({ code: 'BUSINESS_RULE_VIOLATION' }),
    );
  });

  it('rejects a missing header amount', () => {
    expect(() => parseSaleFacts({ saleReference: 'SALE-1', lines: LINES }, null)).toThrowError(
      expect.objectContaining({ code: 'BUSINESS_RULE_VIOLATION' }),
    );
  });

  it('rejects malformed lines and empty payloads', () => {
    expect(() =>
      parseSaleFacts(
        { saleReference: 'SALE-1', lines: [{ ...LINES[0], amountMinor: '12.50' }] },
        '1250',
      ),
    ).toThrowError(expect.objectContaining({ code: 'BUSINESS_RULE_VIOLATION' }));

    expect(() => parseSaleFacts({ saleReference: 'SALE-1', lines: [] }, '0')).toThrowError(
      expect.objectContaining({ code: 'BUSINESS_RULE_VIOLATION' }),
    );
  });
});
