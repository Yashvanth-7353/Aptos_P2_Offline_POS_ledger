# migrations

Versioned plain SQL migrations, applied by the single runner in `src/shared/db/migrations.ts`
(T009). Run them with `npm run db:migrate`, which builds the project and executes the compiled
entry point `dist/bootstrap/migrate.js` against `DATABASE_URL`.

Rules:

- File names are `YYYYMMDDHHMMSS_short_description.sql`, ordered by timestamp. The runner rejects
  any other name, and rejects two files that share a version.
- A migration that has been applied anywhere is immutable. The runner stores a SHA-256 checksum in
  `schema_migrations` and refuses to run if a recorded file changed; corrections are new migrations
  (`CONVENTIONS.md` §4).
- Each file is plain SQL so constraints, partial indexes, and lock-relevant DDL stay visible and
  reviewable (ADR-018). No ORM-generated schema.
- Each file runs in its own transaction together with its history row, so a failing migration leaves
  neither schema changes nor a history record. Multi-statement SQL is therefore allowed, but SQL that
  cannot run inside a transaction (for example `CREATE INDEX CONCURRENTLY`) is not.
- The runner takes a session advisory lock for the whole run, so two concurrent runners serialise
  instead of applying the same file twice. A second run reports pending files as already applied.
- Statements run with `statement_timeout` disabled for the migration session only, because DDL can
  legitimately exceed the application timeout. It is restored before the client returns to the pool.
- Line endings are normalised to LF before hashing, so a Windows checkout does not look like an
  edited migration.
- Schema DDL mirrors `STACK.md` §5. Any added column or index must be justified in
  `IMPLEMENTATION_LOG.md` and must not remove a documented invariant.

Applied migrations so far:

| Version | File | Contents |
|---|---|---|
| `20261204120000` | `20261204120000_create_core_event_storage.sql` | Stores, terminals, ingestion batches, immutable POS events, processing state, event dependencies and their indexes (T010). |
| `20261204130000` | `20261204130000_create_financial_sales_projection_schema.sql` | Sale and sale-line aggregates, immutable financial postings, business-day and close records, projection generations, store-day totals, per-store offsets and snapshots (T011). |
| `20261204140000` | `20261204140000_create_giftcard_loyalty_schema.sql` | Gift cards, leases, redemptions, card ledger, loyalty operations, per-replica components and balances (T012). |
