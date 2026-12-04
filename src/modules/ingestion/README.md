# Ingestion module

Owns durable acceptance of terminal batches and the read views over committed ingestion state
(`STACK.md` §5.2, §6.1–§6.3).

## Rules

- **Validate before persisting.** The envelope, every event schema, the event-count bound, the
  canonical byte bound and duplicate event IDs/sequences inside a batch are checked before a
  connection is opened. A malformed batch commits nothing.
- **The store comes from the terminal.** The request never carries a store; the canonical payload
  uses the store registered for the authenticated terminal.
- **One transaction per acceptance.** The batch row, each new event identity and its `RECEIVED`
  processing state commit together. Any conflict rolls the whole batch back.
- **Identity is the canonical hash.** An identical retry returns the committed state; the same
  batch or event ID with a different hash is a conflict, never an overwrite.
- **`pos_events` is immutable.** Lifecycle changes belong to `event_processing_state`.
- **Reads are store-scoped.** Another store's batch or event is reported as not found.

## Layers

- `domain/batch-request.ts` — untrusted request validation and the canonical payload.
- `application/ingestion-repository.ts` — the acceptance port and read models.
- `infrastructure/postgres-ingestion-repository.ts` — PostgreSQL implementation.
- `src/api/ingestion-routes.ts` — HTTP adapter; authentication and store scoping happen there.
