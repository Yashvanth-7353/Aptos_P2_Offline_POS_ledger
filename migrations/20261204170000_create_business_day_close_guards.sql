-- Business-day close is a one-time financial fact (T021; ADR-010, ADR-011).
--
-- A CLOSED day and its close record must never change. The application already refuses to post to
-- a closed day, but these guards make the rule true for every path, including psql and a future
-- module: a late effect is a new adjustment posting in a later open day, never an edit here.

-- The close record is append-only, like financial_postings.
CREATE OR REPLACE FUNCTION reject_business_day_close_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'business_day_close_records is append-only; a closed day is never rewritten'
    USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER business_day_close_records_append_only
BEFORE UPDATE OR DELETE ON business_day_close_records
FOR EACH ROW
EXECUTE FUNCTION reject_business_day_close_mutation();

-- A CLOSED day is sealed: no status change, no new close hash, no deletion.
-- A day may still move OPEN -> CLOSING -> CLOSED (the close transaction), and an OPEN day's
-- unresolved-dependency counter may be refreshed while it is still open.
CREATE OR REPLACE FUNCTION reject_closed_business_day_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status = 'CLOSED' THEN
      RAISE EXCEPTION 'business day % for store % is CLOSED and cannot be deleted',
        OLD.business_day, OLD.store_id
        USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.status = 'CLOSED' THEN
    RAISE EXCEPTION 'business day % for store % is CLOSED and cannot change',
      OLD.business_day, OLD.store_id
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER business_days_closed_immutable
BEFORE UPDATE OR DELETE ON business_days
FOR EACH ROW
EXECUTE FUNCTION reject_closed_business_day_mutation();

-- A CLOSED day must carry the evidence that seals it: when it closed and the hash of that report.
ALTER TABLE business_days
  ADD CONSTRAINT business_days_closed_fields CHECK (
    status <> 'CLOSED' OR (closed_at IS NOT NULL AND close_hash IS NOT NULL)
  );
