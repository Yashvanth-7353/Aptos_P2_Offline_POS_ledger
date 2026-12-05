import type { PoolClient } from 'pg';

import { AppError } from '../../../shared/errors/app-error.js';

/**
 * Read port for the store attributes a posting decision depends on (T021).
 *
 * The store's IANA zone and its local cutoff decide which business day owns an instant, so both
 * the sales module and the business-days module read them through this one query instead of
 * carrying their own copy of the rule.
 */

export interface StoreClock {
  readonly timezone: string;
  /** Local cutoff formatted `HH:MM`, the shape `businessDayOf` accepts. */
  readonly business_day_cutoff: string;
}

export async function loadStoreClock(client: PoolClient, storeId: string): Promise<StoreClock> {
  const result = await client.query<StoreClock>(
    `SELECT timezone, to_char(business_day_cutoff, 'HH24:MI') AS business_day_cutoff
       FROM stores
      WHERE store_id = $1`,
    [storeId],
  );
  const row = result.rows[0];

  if (row === undefined) {
    throw new AppError('BUSINESS_RULE_VIOLATION', `Unknown store ${storeId}`);
  }

  return row;
}
