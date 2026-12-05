-- Reporting reads (T022; STACK.md §6.4–§6.5, §7.3).
--
-- Adjustment details are read by store and posting day, ordered by the committed per-store
-- partition sequence for stable keyset pagination. The existing
-- idx_financial_postings_partition covers store/day/currency but not that ordering, so add a
-- partial index that holds only adjustment rows: it is the working set a close review reads.
-- store_day_totals and business_days are already covered by their primary keys
-- (generation_id, store_id, business_day, currency_code) and (store_id, business_day).

CREATE INDEX idx_financial_postings_adjustments
  ON financial_postings (store_id, posting_business_day, partition_sequence)
  WHERE category = 'ADJUSTMENTS';
