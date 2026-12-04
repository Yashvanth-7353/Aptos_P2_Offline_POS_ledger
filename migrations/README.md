# migrations

Versioned plain SQL migrations, applied by the single runner implemented in T011.

Rules:

- File names are `YYYYMMDDHHMMSS_short_description.sql`, ordered by timestamp.
- A migration that has been applied anywhere is immutable. Corrections are new migrations
  (`CONVENTIONS.md` §4).
- Each file is plain SQL so constraints, partial indexes, and lock-relevant DDL stay visible and
  reviewable (ADR-018). No ORM-generated schema.
- Migrations must be safe to run once; the runner records applied versions and reports already
  applied files instead of reapplying them.
- Schema DDL mirrors `STACK.md` §5. Any added column or index must be justified in
  `IMPLEMENTATION_LOG.md` and must not remove a documented invariant.

This directory currently contains documentation only. The first migration arrives with T012
(stores and terminals).
