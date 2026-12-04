import { describe, expect, it } from 'vitest';

import { SERVICE_NAME } from './service-info.js';

describe('SERVICE_NAME', () => {
  it('is the stable label used by structured logs and health responses', () => {
    expect(SERVICE_NAME).toBe('aptos-p2-pos-ledger');
  });

  it('is a lowercase hyphenated slug with no surrounding whitespace', () => {
    expect(SERVICE_NAME).toBe(SERVICE_NAME.trim());
    expect(SERVICE_NAME).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  });
});
