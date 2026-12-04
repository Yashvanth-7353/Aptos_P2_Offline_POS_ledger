import { describe, expect, it } from 'vitest';

import { AppError } from '../../../shared/errors/app-error.js';
import { parseReturnFacts, parseVoidFacts } from './return-void-payload.js';

const SALE_ID = '018f0000-0000-7000-8000-0000000e0101';

function expectBusinessRule(fn: () => unknown): void {
  expect(fn).toThrow(AppError);
  expect(fn).toThrow(/BUSINESS_RULE_VIOLATION|amount|reference|payload/);
}

describe('parseReturnFacts', () => {
  it('accepts a return whose lines add up to the event amount', () => {
    const facts = parseReturnFacts(
      { lines: [{ saleLineId: 'L1', quantity: '1', amountMinor: '500' }] },
      SALE_ID,
      '500',
    );

    expect(facts).toEqual({
      saleEventId: SALE_ID,
      amountMinor: '500',
      lines: [{ saleLineId: 'L1', quantity: '1', amountMinor: '500' }],
    });
  });

  it('rejects a return without its sale reference', () => {
    expectBusinessRule(() =>
      parseReturnFacts(
        { lines: [{ saleLineId: 'L1', quantity: '1', amountMinor: '500' }] },
        null,
        '500',
      ),
    );
  });

  it('rejects a malformed line', () => {
    expectBusinessRule(() =>
      parseReturnFacts(
        { lines: [{ saleLineId: '', quantity: '1', amountMinor: '500' }] },
        SALE_ID,
        '500',
      ),
    );
  });

  it('rejects lines that do not add up to the event amount', () => {
    expectBusinessRule(() =>
      parseReturnFacts(
        {
          lines: [
            { saleLineId: 'L1', quantity: '1', amountMinor: '300' },
            { saleLineId: 'L2', quantity: '1', amountMinor: '300' },
          ],
        },
        SALE_ID,
        '500',
      ),
    );
  });
});

describe('parseVoidFacts', () => {
  it('accepts a void that references its sale', () => {
    expect(parseVoidFacts({ reason: 'cashier mistake' }, SALE_ID)).toEqual({
      saleEventId: SALE_ID,
    });
  });

  it('rejects a void without a sale reference', () => {
    expectBusinessRule(() => parseVoidFacts({}, null));
  });
});
