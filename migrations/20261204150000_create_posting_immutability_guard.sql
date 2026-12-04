-- Financial postings are append-only (STACK.md §5.4; ADR-011).
--
-- Application code never updates or deletes a posting, and this trigger makes the rule true for
-- every path, including psql and future modules. A correction is a new compensating posting that
-- references the original, never an edit.

CREATE OR REPLACE FUNCTION reject_financial_posting_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'financial_postings is append-only; create a compensating posting instead'
    USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER financial_postings_append_only
BEFORE UPDATE OR DELETE ON financial_postings
FOR EACH ROW
EXECUTE FUNCTION reject_financial_posting_mutation();
