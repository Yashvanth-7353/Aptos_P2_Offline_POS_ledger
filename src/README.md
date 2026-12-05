# Source layout

One codebase, one deployable, several process roles (ADR-001). This file is the map; if a
directory is not listed here it does not belong in `src/`.

```text
src/
├── bootstrap/     composition root: reads config, builds concrete dependencies, injects them
├── shared/        cross-cutting primitives with no business module ownership
├── modules/       business modules; each owns its own domain/application/infrastructure/api layers
├── api/           HTTP adapter: Fastify instance, health and ingestion routes, terminal authentication, error mapping
├── workers/       background process engines (batch claiming/processing; rebuild later)
└── main.ts        process entry point: selects a role and delegates to bootstrap
```

## Dependency direction

| Layer | May depend on | Must not depend on |
|---|---|---|
| `modules/<name>/domain` | language primitives, other domain types | Fastify, `pg`, SQLite, filesystem, environment, clock/ID side effects |
| `modules/<name>/application` | its domain, port interfaces it declares | concrete repositories, `pg`, Fastify |
| `modules/<name>/infrastructure` | `pg`, `better-sqlite3`, crypto, system clock; implements ports | Fastify controllers, HTTP request objects |
| `modules/<name>/api` | its application use cases | SQL, other modules' repositories |
| `workers` | shared pool/logging, processor ports | Fastify, business rules |
| `bootstrap` | everything, for wiring only | business rules |
| `api` | application use cases + typed errors | domain persistence details |

`shared` holds only what several modules legitimately need and what owns no aggregate:

| Path | Contract |
|---|---|
| `shared/money/money.ts` | `Money`: immutable `bigint` minor units plus a required ISO currency; no floating point |
| `shared/hashing/canonical-json.ts` | Canonical JSON (sorted keys, no whitespace) and SHA-256 |
| `shared/events/pos-event.ts` | Versioned Zod schemas for the six POS event types, cross-field refinements, `parsePosEvent`, `hashPosEvent` |
| `shared/time/business-day.ts` | Store-local 02:00 half-open business day from an IANA zone |
| `shared/errors/app-error.ts` | The 16 stable error codes and `AppError`; it does not know HTTP statuses |
| `shared/db/*`, `shared/logging/*`, `shared/service-info.ts` | The process-wide pool/runner, logging and service identity |

It must not become a general "utils" dumping ground (`CONVENTIONS.md` §3.3). A module may import
these primitives; a primitive must not import a module, a repository, `pg` or Fastify.

`api/error-response.ts` is the only place that knows HTTP statuses: it maps a typed error to a
stable status and public body and never echoes an unexpected error's message, SQL or stack.
`api/ingestion-routes.ts` is the transport for the ingestion module: it authenticates, derives the
store from the terminal and delegates validation and persistence.

`shared/db/` holds the process-wide `pg` pool and transaction helper (`database.ts`) and the single
versioned SQL migration runner (`migrations.ts`). Concrete repositories live in their module's
`infrastructure/` layer and receive the pool or a transaction client from the caller.

Enforcement today is review plus ESLint. A machine-checked import-boundary rule will be added when
the first module lands, because a rule over zero files proves nothing.

## Module ownership

Modules are created with their first real implementation, not in advance. Planned, per
`STACK.md` §3 and `TODO.md`: `stores`, `terminals`, `ingestion`, `events`, `sales`, `returns`,
`voids`, `business-days`, `accounting`, `gift-cards`, `loyalty`, `projections`, `reconciliation`,
`simulator`.

`workers/batch/` owns the batch lifecycle: `SKIP LOCKED` claiming, the processing transaction, event-state and batch-status writes, failure recording and the poll loop. The business effect is an injected `BatchProcessor`; `modules/sales/infrastructure/sales-batch-processor.ts` supplies the sale, return and void effects and the `worker` role selects it.

`modules/sales/` owns sale aggregates, financial postings, the store-day totals projection, and return/void corrections. `sales-ledger.ts` is the only place that allocates a posting sequence or moves a projection bucket. Returns and voids are compensating postings; one that arrives before its sale is parked in `event_dependencies` and settled by the sale's transaction in occurrence order, so `v_operational_exceptions` shows unresolved and quarantined work. Postings are append-only and a database trigger enforces it.

`modules/business-days/` owns the 02:00 business-day lifecycle and the posting-day decision. `business-day-ledger.ts` takes the per-store ledger lock (`projection_partition_offsets`), creates a `business_days` row lazily, and either books to the original day or walks forward to the first open day as a `LATE_ADJUSTMENT` in `ADJUSTMENTS`. `PostgresBusinessDayCloser` drains the store's accepted backlog first (ADR-022) and then seals in one transaction (`OPEN -> CLOSING -> CLOSED`), snapshots the totals from `financial_postings`, and writes the append-only close record; repeating a close is a read. The drain runs through `workers/batch/backlog-drainer.ts`, which claims the oldest batch received before the cutoff with `FOR UPDATE` so an in-flight worker is waited for rather than skipped, and the sealing transaction refuses a day whose backlog is not empty. `BusinessDayCloseWorker` is the `day-close` role's poll loop. The store's zone and cutoff are read once through `modules/stores/infrastructure/store-clock.ts`.

`harness/verification/totals-oracle.ts` recomputes expected totals independently of the projection code and is the start of the assessment harness.

`ingestion` owns batch acceptance: request validation, the canonical payload hash, atomic
persistence of the batch, events and initial processing state, retry/conflict identity, and the
store-scoped read views. It is wired into the API by `bootstrap/api.ts`.

`simulator` owns the terminal-local SQLite database, its migrations and the durable local
transaction-plus-outbox write. The runnable `pos-simulator` process (offline mode, batch upload,
Compose service) is added with T032; it consumes this module, not the reverse.

Each module grows the subdirectories it actually needs (`domain`, `application`,
`infrastructure`, `api`). A module does not have to own all four.

## Directory policy

- A directory appears when it receives its first real file. No empty placeholder trees, no
  `.gitkeep` markers: Git cannot track empty directories anyway, so a placeholder adds noise
  without adding structure.
- Tests are colocated with the module they cover and end in `.test.ts`
  (`CONVENTIONS.md` §4). There is therefore no separate `tests/` tree; integration tests that
  need PostgreSQL live beside the code they exercise and use a real database.
- Test-only helpers live in a `testing/` subdirectory (for example `shared/db/testing/`) and are
  excluded from the production build by `tsconfig.build.json`. They are not part of the runtime.
- `pos-simulator/` and `harness/` are separate top-level processes. Their source and Compose
  services appear when their phases start; until then the simulator's terminal-local code lives in
  `modules/simulator/` and no process entry point exists.
