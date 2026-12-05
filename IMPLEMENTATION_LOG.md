# IMPLEMENTATION_LOG.md — Actual Implementation Record

> **Purpose of this file:** This is the implementation-level technical reference for the Aptos P2 project. It records what has *actually* been built, how it works internally, and what state the repository is in. It is not a roadmap and not a progress summary. A reader who has never seen this project should be able to understand the built system from this document plus the source code.
>
> **Maintenance rule:** Update this file after every meaningfully completed TODO task or independent subtask. Record the implementation as it exists in the codebase, never an intention. Never claim functionality, endpoints, tables, or tests exist before they are implemented and verified.

**Project:** Aptos P2 — Offline-First POS Ledger with Gift-Card Protection
**Architecture (locked):** Modular monolith in TypeScript; two stateless Fastify API replicas; PostgreSQL-backed worker; SQLite-backed POS terminal simulator; immutable event log; CQRS-style projections.
**Related project documents:**

| Document | Responsibility | Authority |
|---|---|---|
| `PROJECT.md` | What we are building and why (product requirements, Aptos scope) | Authoritative on behaviour |
| `STACK.md` | Locked stack, schema contracts, API contracts, transaction rules | Authoritative on technical contracts |
| `CONVENTIONS.md` | How code, tests, commits, and branches must be written | Authoritative on process/quality |
| `DECISIONS.md` | Why architectural decisions were made (ADRs) | Authoritative on locked decisions |
| `TODO.md` | What is implemented next, with acceptance criteria | Authoritative on task order |
| `IMPLEMENTATION_LOG.md` | What is actually implemented and how it works | This file — descriptive, not prescriptive |

**Status legend used in this document:** `IMPLEMENTED` (in the codebase and verified) · `PARTIAL` (some parts exist, acceptance criteria not met) · `PLANNED` (described in project documents only, no code) · `BLOCKED` (cannot proceed without a human decision).

---

## CURRENT STATUS BANNER

**Phase 0 (T001–T008), the complete database schema (T009–T012), the shared primitives (T013), the simulator's terminal-local store with its offline uploader (T014–T015), the Fastify API with terminal authentication (T016), idempotent batch ingestion (T017), the database-backed batch worker (T018), sale processing with immutable postings and a store-day projection (T019) and return/void corrections with dependency parking and resolution (T020), and business-day posting, closing and late adjustments (T021) exist.** The repository has a compiling TypeScript project, a working test suite, an explicit layer map, a fail-fast environment contract, a JSON logger that redacts credentials, a PostgreSQL 18.7 service in Compose, one bounded `pg` pool per process with explicit transactions and timeouts, the single timestamped SQL migration runner with its `schema_migrations` history table, every table `STACK.md` §5 names, and the money, canonical-hash, event-schema, business-day and typed-error primitives. All gates (`typecheck`, `build`, `lint`, `format:check`, `test`, `test:coverage`) exit 0 and **344 tests pass**, including 138 integration tests that ran against a real PostgreSQL server.

Three process roles run: the API accepts terminal batches, the worker settles sale, return and void batches into aggregates, postings and store-day totals and resolves corrections that arrived before their sale, and `day-close` seals a store's business day at its local 02:00 boundary and turns later effects into adjustments. There is no runnable POS simulator process. `src/` contains `shared/service-info.ts`, `shared/logging/*`, `shared/db/*`, `shared/money/*`, `shared/hashing/*`, `shared/events/*`, `shared/time/*`, `shared/errors/*`, `api/{app.ts,ingestion-routes.ts,terminal-auth.ts,terminal-authenticator.ts,error-response.ts}`, `modules/ingestion/*`, `modules/sales/*`, `modules/business-days/*`, `modules/stores/*`, `modules/simulator/*`, `workers/batch/*`, `main.ts`, `bootstrap/{api.ts,worker.ts,day-close.ts,database.ts,config/app-config.ts}`, and the migration CLI entry point.

---

## A. Current application status

### A.1 Snapshot

| Item | State |
|---|---|
| Current development phase | Phase 5 — Business-day close, late adjustments and reporting |
| Completed TODO task IDs | T001, T002, T003, T004, T005, T006, T007, T008, T009, T010, T011, T012, T013, T014, T015, T016, T017, T018, T019, T020, T021, T022, T023, T024, T025, T026 |
| Current task ID | None in progress. Next task is **T027** — Implement deterministic totals hashing and safe shadow-generation rebuild |
| Remaining major tasks | T022–T032 (Phases 5–10 of `TODO.md`) |
| Application run status | The API role runs locally (`npm run api`) and as the Compose `api` service; `/health/live` answers 200, `/health/ready` reports the database round trip, and the three ingestion routes accept and report batches. The worker role (`node dist/main.js worker`) claims sale, return and void batches, resolves parked dependencies and writes aggregates, postings and totals. The `day-close` role (`node dist/main.js day-close`) closes every due store-day and books later effects as adjustments. There is no runnable POS simulator process. 344 tests pass. |
| Test status | Vitest; 344 tests in 46 files, all passing headlessly. 206 are unit tests, including 32 against throw-away SQLite files; 138 are PostgreSQL integration tests (8 pool/runner, 12 core schema, 14 financial/projection, 10 gift-card/loyalty, 7 terminal authentication, 8 ingestion, 9 worker lifecycle, 9 sale processing, 9 return/void processing, 12 business-day close, 3 close/post concurrency, 8 reporting, 10 gift-card redemption, 8 gift-card lease, 6 lease reconciliation, 5 loyalty convergence) that create and drop their own throw-away database. Race tests run independent pools to model two API replicas, two workers and two closers. No replay or load tests yet. |
| Database status | PostgreSQL 18.7 (`postgres:18.7-alpine`) in Compose with a named volume at `/var/lib/postgresql` and a `pg_isready` health check, verified healthy and durable across a restart. Twenty-four central tables plus one view exist: `schema_migrations` plus every table in `STACK.md` §5, and six migrations are applied. The simulator has a separate four-table SQLite schema (`local_transactions`, `event_outbox`, `terminal_sequence`, `offline_leases`) in a per-terminal file (Section D.10). No seed data. |
| Version control | `main` at `3d45e33` (merge of PR #1, containing T001–T020). T021 is developed and pushed on `feature/business-day-close`. T022 is committed locally on `feature/daily-totals-query-api`, branched from the T021 head. T023 is committed locally on `feature/gift-card-redemption`, branched from the T022 commit; a review-fix commit on that branch closes two T022/T023 findings. T024 is committed locally on `feature/offline-lease-allocation`, branched from the review fix. T025 is committed locally on `feature/offline-spending-reconciliation`, branched from T024. T026 is committed locally on `feature/loyalty-pn-counter`, branched from T025. None of these branches is pushed or merged. |
| Known blockers | None for Phase 5. The assessment deadline remains unconfirmed (a human decision; see Section I.1). |

### A.2 Implemented features

1. **Repository ignore policy** (`.gitignore`) — prevents secrets, local SQLite databases, dependency folders, build output, coverage, logs, Docker volumes, and generated artifacts from being committed. Verified path-by-path (see Section G).
2. **This implementation log** — the living technical record required by the project instructions.
3. **Node/npm runtime pin** (`.nvmrc`, `package.json`, `package-lock.json`) — records the supported Node 24 range, pins npm `12.0.2`, and commits a dependency graph that `npm ci` installs reproducibly. No dependencies or scripts are declared yet.
4. **Private repository visibility** — confirmed by the owner; unauthenticated GitHub API access to the repository now returns `404`, the expected response for a private repository.
5. **Strict TypeScript compilation contract** (`tsconfig.json`, `src/shared/service-info.ts`, `package.json` scripts) — strict flags enabled with no escape hatches, explicit `src`/`dist` layout, and an emitted ESM artifact verified to load under Node 24. No strict option is disabled.
6. **Formatting and lint contract** (`eslint.config.js`, `.prettierrc.json`, `.prettierignore`, `.gitattributes`) — one Prettier style, type-aware ESLint rules (verified to reject `any` and unawaited promises), and LF line endings on every platform.
7. **Unit test runner** (`vitest`, `@vitest/coverage-v8`, `tsconfig.build.json`) — three npm scripts plus a first real test; the production build config excludes test files so tests are typechecked but never compiled into `dist/`.
8. **Source directory skeleton with boundary documentation** (`src/README.md`, `src/bootstrap/`, `src/api/`, `src/workers/`, `src/modules/`, `migrations/`) — each directory states its responsibility, allowed dependencies, and forbidden imports; no empty per-module trees were created in advance.
9. **Fail-fast environment contract** (`src/bootstrap/config/app-config.ts`, `.env.example`) — one Zod schema validates every required variable, maps it to a frozen camelCase `AppConfig`, and reports all problems by variable name without echoing secret values.
10. **Structured JSON logging with redaction** (`src/shared/logging/`) — Pino root logger with service/env base fields, request/correlation ID child loggers, and path-based redaction proven by tests to strip bearer tokens and signed lease tokens.
11. **PostgreSQL development datastore** (`compose.yaml`) — PostgreSQL 18.7 with the 18+ data layout, a named volume, an env-overridable credential set matching `.env.example`, a `pg_isready` health check, and a restart policy. Verified healthy and durable across a container restart and an image re-create.
12. **One bounded database pool per process** (`src/shared/db/database.ts`, `src/bootstrap/database.ts`) — pool size, connection timeout, idle timeout and statement timeout are explicit; multi-step work runs on one `pg` client inside one transaction; a failed unit of work rolls back and rethrows the original error; health checks return a result instead of throwing; shutdown is idempotent.
13. **Single timestamped SQL migration runner** (`src/shared/db/migrations.ts`, `src/bootstrap/migrate.ts`, `npm run db:migrate`) — validates and orders migration files, serialises concurrent runners with a session advisory lock, creates and uses `schema_migrations`, applies each pending file in its own transaction with its history row, refuses to run when an applied file's checksum changed, and reports what it applied versus what was already applied.
14. **Core POS event-storage schema** (`migrations/20261204120000_create_core_event_storage.sql`) — stores, terminals, ingestion batches, immutable POS events, per-event processing state and durable return/void dependency rows, with foreign keys, per-terminal sequence uniqueness, allowed-state checks, non-negative amounts, and the three indexes plus two partial worker-claim indexes that ingestion and dependency lookup need. Enforced by 12 integration tests against real PostgreSQL.
15. **Financial, sales and projection schema** (`migrations/20261204130000_create_financial_sales_projection_schema.sql`) — sale and sale-line aggregates with cumulative-return caps, immutable financial postings linked to their source event and both business days, business-day and close records, projection generations and the single active pointer, store-day totals keyed by generation/store/day/currency, per-store sequence offsets and snapshot metadata. All money is `BIGINT` minor units. Enforced by 14 integration tests against real PostgreSQL.
16. **Gift-card and loyalty schema** (`migrations/20261204140000_create_giftcard_loyalty_schema.sql`) — signed card balances with a separate non-negative overdraft limit, leases that must be positive and expire after issue, redemptions and ledger entries keyed by their source event, loyalty operations keyed by their event, one counter component per customer/replica and one balance row per customer. Enforced by 10 integration tests against real PostgreSQL.
17. **Shared domain primitives and contracts** (`src/shared/money/`, `src/shared/hashing/`, `src/shared/events/`, `src/shared/time/`, `src/shared/errors/`, `src/api/error-response.ts`) — an immutable `Money` with `bigint` minor units and a mandatory three-letter currency; canonical JSON plus SHA-256; versioned Zod schemas for all six event types with cross-field refinements and a canonical payload hash; a store-local 02:00 business-day calendar that uses the IANA zone and survives both DST transitions; and the 16 stable error codes with one HTTP mapping that never echoes an unexpected error. Enforced by 54 unit tests (9 money, 9 hashing, 15 event, 10 business-day, 4 error, 7 mapping).
18. **Simulator terminal-local store** (`src/modules/simulator/infrastructure/`) — four ordered SQLite migrations recorded in `PRAGMA user_version`, a WAL database with foreign keys and `synchronous = FULL`, a migration guard that refuses a newer schema and closes its handle on failure, and an atomic write that stores the local transaction, allocates the per-terminal sequence and inserts the `PENDING` outbox row in one immediate transaction. A retry reuses the original event ID, sequence and hash but is rejected if it arrives from another terminal or store; different content under the same ID is rejected without overwriting. Enforced by 10 tests against throw-away SQLite files.
19. **Simulator offline batch upload** (`src/modules/simulator/application/`, `domain/`) — an online/offline mode that sends nothing while disconnected; a batch formed once with a persisted `batch_id`, a canonical `payloadSha256` and a bounded event count and byte size; a bounded exponential retry with jitter and a persisted `next_attempt_at`; and acknowledgement only after the injected transport confirmed durable acceptance, so a lost response retries the identical batch. Enforced by 7 acceptance tests with a fake transport and 5 pure retry-policy tests.

20. **Fastify API with terminal authentication** (`src/api/app.ts`, `src/api/terminal-auth.ts`, `src/api/terminal-authenticator.ts`, `src/bootstrap/api.ts`, `src/main.ts`, `Dockerfile`, `.dockerignore`) — one Fastify instance with the shared Pino logger, server-assigned request IDs, `/health/live` and a `/health/ready` that returns 503 `DATABASE_UNAVAILABLE` when PostgreSQL is unreachable, a stable error handler, and bearer authentication that looks up `sha256(token)` in `terminals`, rejects unknown/revoked terminals and inactive stores, and rejects a valid terminal reading another store. The API runs locally and as the Compose `api` service; 17 new tests (5 app, 5 preHandler, 7 real-PostgreSQL authentication).

21. **Idempotent batch ingestion** (`src/modules/ingestion/**`, `src/api/ingestion-routes.ts`) — validates the envelope, every event schema, event-count and canonical-byte bounds, and duplicate event IDs/terminal sequences before opening a connection; derives the store from the authenticated terminal; commits the batch, immutable events and `RECEIVED` processing states in one transaction; treats an identical retry as a duplicate and a changed payload under a used batch or event ID as a conflict; serves batch status counts and immutable event inspection scoped to the terminal's store. Verified with 29 tests (9 domain, 12 HTTP, 8 real-PostgreSQL) and an end-to-end HTTP run against a throw-away database.

22. **Database-backed batch worker** (`src/workers/batch/**`, `src/bootstrap/worker.ts`) — claims one batch per transaction with `FOR UPDATE SKIP LOCKED`, loads its events, runs an injected processor inside the same transaction, persists event states and the final batch status, and commits all of it together. A processor failure rolls back the claim and every effect; a separate transaction records `FAILED_RETRYABLE` (or `FAILED_FINAL` at the attempt bound, or immediately for a permanent failure). Poll loops provide bounded concurrency, and `stop()` claims nothing new while waiting for the in-flight batch before closing the pool. Verified with 9 real-PostgreSQL tests; the business processor arrives with T019.

23. **Sale processing, postings and store-day projection** (`src/modules/sales/**`, `src/harness/verification/totals-oracle.ts`, migration `20261204150000`) — validates the stored sale payload against its header amount, creates the sale and line aggregates idempotently, computes the store-local business day, appends one signed `SALE` posting per sale with a committed per-store sequence, and updates the active store-day totals generation in the same transaction. A database trigger rejects every `UPDATE` or `DELETE` on `financial_postings`. The independent oracle recomputes expected totals from scenario inputs. Verified with 15 tests plus an end-to-end run of the real `worker` role.
24. **Return and void corrections** (`src/modules/sales/**`, migration `20261204160000`) — a return writes a compensating `RETURN` posting and moves the projection's returns bucket, capping both per-line and aggregate returned amounts; a void writes a `VOID_REVERSAL` posting for the unreturned remainder and marks the sale `VOIDED`. A correction that arrives before its sale is parked in `event_dependencies` as `PENDING_DEPENDENCY`; posting the sale settles its unresolved dependants in occurrence order in the same transaction, so a void-before-sale leaves a visible sale and reversal and a net of zero. Over-returns, second voids and voids after a partial return never post; the last is quarantined. `v_operational_exceptions` lists unresolved dependencies with their age and quarantined events. Verified with 15 new tests (6 unit, 9 PostgreSQL integration).
25. **Business-day posting, closing and late adjustments** (`src/modules/business-days/**`, `src/modules/stores/infrastructure/store-clock.ts`, `src/shared/time/business-day.ts`, `src/modules/sales/infrastructure/**`, migration `20261204170000`) — every posting and every close takes the same per-store ledger lock and then the `business_days` row, so they are totally ordered for one store. An effect whose original day is still `OPEN` posts there; a `CLOSED` day sends it to the first day after it that is not closed as `LATE_ADJUSTMENT`/`ADJUSTMENTS`, keeping `original_business_day` and, for corrections, `reference_posting_id`. A close first drains the store's accepted backlog through the batch worker and then seals: one transaction (`OPEN -> CLOSING -> CLOSED`) that snapshots totals from `financial_postings`, counts unresolved dependencies, and writes an append-only close record with a canonical SHA-256; the seal refuses a day whose backlog is not empty (ADR-022). Repeating or racing a close returns the stored record. `CLOSED` days and close records reject `UPDATE`/`DELETE` in the database. Verified with 25 new tests (10 unit, 15 PostgreSQL), including both close/post lock orders, a backlogged batch, and waiting for an in-flight claim.

No user-facing product feature exists yet.

### A.3 Partially implemented features

| Feature | What exists | What is missing |
|---|---|---|
| None | — | — |

Every task that has been started (T001–T020) is complete; nothing is half-implemented.

### A.4 Not yet implemented

Everything the product requires: the remaining business domains (gift cards online and offline, loyalty), projection rebuild/hashing/snapshots, the POS simulator process and its concrete HTTP transport (its durable local store and offline batch uploader exist), the full assessment harness, the optional explorer, a totals read API, Docker Compose orchestration beyond the API, worker and PostgreSQL services, `README.md`, and `DESIGN.md`.

### A.5 Current execution reality

`typecheck`, `build`, `lint`, `format`/`format:check`, `test` and `test:coverage` work, `docker compose up -d postgres` starts the database, `npm run db:migrate` applies pending migrations, `npm run build && npm run api` (or `docker compose up -d api`) starts the API with working health and ingestion endpoints, `node dist/main.js worker` starts the sale, return and void worker, and `node dist/main.js day-close` closes every due store-day. There is no simulator process and no totals API yet. Section J lists exactly what can be executed today.

---

## B. Actual system architecture

### B.1 What physically exists in the repository now

```text
Aptos/P2
├── .git/                     (repository metadata)
├── .freebuff/                Desktop tooling marker (ignored, not committed)
├── .gitattributes            LF line-ending normalisation — IMPLEMENTED
├── .gitignore                Ignore policy — IMPLEMENTED
├── .nvmrc                    Node 24 pin — IMPLEMENTED
├── .prettierignore           Formatting exclusions — IMPLEMENTED
├── .prettierrc.json          Prettier contract — IMPLEMENTED
├── CONVENTIONS.md            Project document
├── DECISIONS.md              Project document
├── IMPLEMENTATION_LOG.md     This file — IMPLEMENTED (living document)
├── PROJECT.md                Project document
├── STACK.md                  Project document
├── TODO.md                   Project document
├── .env.example              Safe local placeholders (validated by the config schema) — IMPLEMENTED
├── .dockerignore             Build-context exclusions (secrets, local data, output) — IMPLEMENTED
├── Dockerfile                API image: Debian slim, built once, unprivileged runtime — IMPLEMENTED
├── compose.yaml              PostgreSQL 18.7 and API services, named volume, health checks — IMPLEMENTED
├── eslint.config.js          Flat, type-aware ESLint config — IMPLEMENTED
├── migrations/               Versioned SQL migrations (all three schema migrations applied) — IMPLEMENTED
├── package.json              npm manifest: ESM, scripts, engines, exact devDependencies — IMPLEMENTED
├── package-lock.json         Lockfile v3 with the pinned toolchain — IMPLEMENTED (generated)
├── tsconfig.json             Strict compiler contract — IMPLEMENTED
├── tsconfig.build.json       Production build (excludes tests and test-only helpers) — IMPLEMENTED
├── src/
│   ├── README.md             Layer map, dependency rules, directory policy — IMPLEMENTED
│   ├── api/
│   │   ├── README.md             HTTP adapter boundary — IMPLEMENTED
│   │   ├── app.ts                Fastify app, health routes, error mapping — IMPLEMENTED
│   │   ├── app.test.ts           5 health/request-ID/log tests — IMPLEMENTED
│   │   ├── ingestion-routes.ts   Batch acceptance, batch status, event inspection — IMPLEMENTED
│   │   ├── ingestion-routes.test.ts  12 HTTP contract tests — IMPLEMENTED
│   │   ├── terminal-auth.ts      Authenticating preHandler + store check — IMPLEMENTED
│   │   ├── terminal-auth.test.ts 5 preHandler tests — IMPLEMENTED
│   │   ├── terminal-authenticator.ts  Bearer hash lookup and status checks — IMPLEMENTED
│   │   ├── terminal-authenticator.integration.test.ts  7 real-PostgreSQL tests — IMPLEMENTED
│   │   ├── error-response.ts     Typed error → stable HTTP status/message — IMPLEMENTED
│   │   └── error-response.test.ts  7 mapping and non-leakage tests — IMPLEMENTED
│   ├── bootstrap/
│   │   ├── api.ts                   API composition root and graceful shutdown — IMPLEMENTED
│   │   ├── worker.ts                Worker composition root, signals, pool lifecycle — IMPLEMENTED
│   │   ├── database.ts              Configuration → one bounded pool, per process role — IMPLEMENTED
│   │   ├── database.test.ts         5 tests for pool mapping and lifecycle — IMPLEMENTED
│   │   ├── migrate.ts               Migration CLI entry point (`npm run db:migrate`) — IMPLEMENTED
│   │   └── config/
│   │       ├── app-config.ts        Environment schema + fail-fast loader — IMPLEMENTED
│   │       └── app-config.test.ts   13 unit tests for the environment contract — IMPLEMENTED
│   ├── workers/
│   │   └── batch/
│   │       ├── batch-processor.ts              Processor port, claimed batch/event types — IMPLEMENTED
│   │       ├── batch-worker.ts                 Claim, transaction, retry, shutdown — IMPLEMENTED
│   │       └── batch-worker.integration.test.ts  9 real-PostgreSQL tests — IMPLEMENTED
│   ├── harness/
│   │   └── verification/
│   │       ├── totals-oracle.ts                Independent expected-totals calculation — IMPLEMENTED
│   │       └── totals-oracle.test.ts           3 hand-computed checks — IMPLEMENTED
│   ├── modules/
│   │   ├── ingestion/
│   │   │   ├── README.md                       Module boundary and acceptance rules — IMPLEMENTED
│   │   │   ├── domain/
│   │   │   │   ├── batch-request.ts            Envelope/event validation and canonical payload — IMPLEMENTED
│   │   │   │   └── batch-request.test.ts       9 validation unit tests — IMPLEMENTED
│   │   │   ├── application/
│   │   │   │   └── ingestion-repository.ts     Acceptance port and read models — IMPLEMENTED
│   │   │   └── infrastructure/
│   │   │       ├── postgres-ingestion-repository.ts    Atomic acceptance and queries — IMPLEMENTED
│   │   │       └── postgres-ingestion.integration.test.ts  8 real-PostgreSQL tests — IMPLEMENTED
│   │   ├── sales/
│   │   │   ├── domain/
│   │   │   │   ├── sale-payload.ts             Stored-payload validation and line sums — IMPLEMENTED
│   │   │   │   ├── sale-payload.test.ts        4 unit tests — IMPLEMENTED
│   │   │   │   ├── return-void-payload.ts      Return lines, sale reference checks — IMPLEMENTED
│   │   │   │   └── return-void-payload.test.ts 6 unit tests — IMPLEMENTED
│   │   │   └── infrastructure/
│   │   │       ├── sales-ledger.ts             Posting sequence and projection writers — IMPLEMENTED
│   │   │       ├── sales-batch-processor.ts    Sales, returns, voids, dependencies — IMPLEMENTED
│   │   │       ├── sales-batch-processor.integration.test.ts  9 real-PostgreSQL tests — IMPLEMENTED
│   │   │       └── return-void-processor.integration.test.ts  9 real-PostgreSQL tests — IMPLEMENTED
│   │   └── simulator/
│   │       ├── README.md                  Module boundary and durability rules — IMPLEMENTED
│   │       ├── application/
│   │       │   ├── batch-transport.ts      Upload port and durable acceptance — IMPLEMENTED
│   │       │   ├── outbox-port.ts          Outbox port used by the uploader — IMPLEMENTED
│   │       │   ├── batch-uploader.ts       Offline mode, stable batches, ack — IMPLEMENTED
│   │       │   └── batch-uploader.test.ts  7 acceptance tests — IMPLEMENTED
│   │       ├── domain/
│   │       │   ├── retry-policy.ts         Bounded exponential backoff + jitter — IMPLEMENTED
│   │       │   └── retry-policy.test.ts    5 unit tests — IMPLEMENTED
│   │       └── infrastructure/
│   │           ├── local-migrations.ts       4 ordered SQLite migrations — IMPLEMENTED
│   │           ├── local-database.ts         WAL, FK, FULL sync, migration guard — IMPLEMENTED
│   │           ├── local-event-store.ts      Atomic transaction + outbox write — IMPLEMENTED
│   │           ├── local-outbox-repository.ts Batch selection, trim, ack — IMPLEMENTED
│   │           └── local-event-store.test.ts 10 acceptance tests — IMPLEMENTED
│   ├── shared/
│   │   ├── db/
│   │   │   ├── database.ts          Bounded pool, transactions, health, idempotent close — IMPLEMENTED
│   │   │   ├── database.integration.test.ts  8 real-PostgreSQL tests — IMPLEMENTED
│   │   │   ├── migrations.ts        Timestamped SQL runner and history table — IMPLEMENTED
│   │   │   ├── migrations.test.ts   8 discovery, naming and checksum tests — IMPLEMENTED
│   │   │   ├── schema.integration.test.ts   12 core-schema constraint and index tests — IMPLEMENTED
│   │   │   ├── financial-schema.integration.test.ts  14 financial/projection constraint tests — IMPLEMENTED
│   │   │   ├── giftcard-loyalty-schema.integration.test.ts  10 gift-card/loyalty constraint tests — IMPLEMENTED
│   │   │   └── testing/scratch-database.ts  Test-only isolated database harness — IMPLEMENTED (excluded from build)
│   │   ├── errors/
│   │   │   ├── app-error.ts          Stable codes, AppError, type guard — IMPLEMENTED
│   │   │   └── app-error.test.ts      4 tests — IMPLEMENTED
│   │   ├── events/
│   │   │   ├── pos-event.ts           Versioned Zod schemas + payload hash — IMPLEMENTED
│   │   │   └── pos-event.test.ts       15 validation and hashing tests — IMPLEMENTED
│   │   ├── hashing/
│   │   │   ├── canonical-json.ts       Canonical JSON and SHA-256 — IMPLEMENTED
│   │   │   └── canonical-json.test.ts  9 tests — IMPLEMENTED
│   │   ├── logging/
│   │   │   ├── log-levels.ts         Log level vocabulary shared with config — IMPLEMENTED
│   │   │   ├── logger.ts             Pino factory, redaction, request context — IMPLEMENTED
│   │   │   └── logger.test.ts        9 tests for JSON shape, levels, redaction — IMPLEMENTED
│   │   ├── money/
│   │   │   ├── money.ts               Bigint minor-unit value object — IMPLEMENTED
│   │   │   └── money.test.ts           9 tests — IMPLEMENTED
│   │   ├── time/
│   │   │   ├── business-day.ts         IANA business-day calendar (02:00) — IMPLEMENTED
│   │   │   └── business-day.test.ts     10 cutoff/DST tests — IMPLEMENTED
│   │   ├── service-info.ts       Service name constant (log/health label) — IMPLEMENTED
│   │   └── service-info.test.ts  First unit test (Vitest) — IMPLEMENTED
│   └── workers/              Background workers (README only until T040) — SKELETON
├── coverage/                 Coverage report (ignored, not committed)
└── dist/                     Build output (ignored, not committed)
```

The code-bearing part is a flat library plus its build configuration: `shared/service-info.ts`, `shared/logging/*`, `shared/db/*`, `shared/money/*`, `shared/hashing/*`, `shared/events/*`, `shared/time/*`, `shared/errors/*`, `api/error-response.ts` and `bootstrap/*` compile to ESM in `dist/` with declarations and source maps. The only running component is the PostgreSQL container; the only executable entry point is the migration CLI. The API role is the only runnable process; there is no worker and no runnable simulator process, and the only routes are health checks. `modules/simulator/` is the first business module and holds only the terminal-local store. Any architecture diagram showing the worker or a running terminal would still be false and this section stops here.

### B.2 Planned architecture (NOT implemented — reference only)

> **Everything in this subsection is PLANNED.** It is reproduced from `STACK.md` and `DECISIONS.md` so the intended shape is visible, and it must be replaced by verified descriptions as each component is built. Do not treat any node below as existing.

**Process topology (planned):**

```mermaid
flowchart LR
  subgraph Edge["Terminal edge (planned)"]
    SIM["pos-simulator<br/>SQLite local transaction + outbox"]
  end
  subgraph ApiTier["API tier (planned)"]
    A["api-a :3001<br/>stateless Fastify"]
    B["api-b :3002<br/>stateless Fastify"]
  end
  W["worker (planned)<br/>batch processor, dependency resolver,<br/>day-close scheduler, projection rebuild"]
  PG[("PostgreSQL 18 (planned)<br/>single authoritative store")]

  SIM -- "HTTPS JSON batches (planned)" --> A
  SIM -- "HTTPS JSON batches (planned)" --> B
  A --> PG
  B --> PG
  W --> PG
```

**Layer dependency direction (planned, per `STACK.md` §3):**

```mermaid
flowchart TB
  BOOT["bootstrap — composition root"] --> API["api — HTTP adapters (Fastify)"]
  BOOT --> APP["application — use cases"]
  BOOT --> INF["infrastructure — pg / SQLite / crypto / clock"]
  API --> APP
  APP --> DOM["domain — entities, policies, value objects"]
  INF -. "implements ports declared by" .-> APP
  INF -. "implements ports declared by" .-> DOM
  DOM -. "must not import" .-> INF
  DOM -. "must not import" .-> API
```

**Planned ingestion flow (PLANNED):** terminal authenticates with a bearer credential → batch envelope validated completely before any write → per-event schema validation and canonical payload hashing → one transaction inserts batch identity, new `pos_events`, and initial `event_processing_state` rows → duplicate/conflict classification by event ID plus payload hash → commit → durable acceptance response.

**Planned processing flow (PLANNED):** worker claims an `ACCEPTED` batch with `FOR UPDATE SKIP LOCKED` → one bounded transaction applies eligible domain effects → sale aggregates, dependency parking, financial postings, store-day projection deltas, event states, and batch status all commit together → readers see the previous committed state or the whole new state, never a partial batch.

**Planned transaction boundaries (PLANNED):**

| Boundary | Contents | Reason |
|---|---|---|
| Batch acceptance | batch row + event rows + processing-state rows | A batch is durably accepted all-or-nothing |
| Batch processing | postings + projection deltas + event states + batch status | No partially applied batch is ever visible |
| Gift-card lease issue | card row lock + lease row | Global escrow inequality must hold at all times |
| Online redemption | card row lock + redemption row + ledger entry + balance update | Exactly one of two concurrent debits succeeds |
| Lease reconciliation | card + lease locks + debits + lease close | Debits applied once, unused authority released only after fencing |
| Day close | business-day row lock + status transition + close record | Posting and closing serialize on the same row |

**Planned consistency and recovery guarantees (PLANNED):** uniqueness constraints are the cross-replica idempotency mechanism (never in-process memory); a crash before commit rolls the transaction back and the batch becomes claimable again; accepted events, postings, ledger entries, and loyalty operations are immutable; read models are disposable projections rebuilt from immutable facts.

These planned items are **not verified** in any way, because none of the code exists.

---

## C. Detailed feature implementation records

### C.1 T001 — Repository privacy boundary and ignore policy

**Status:** IMPLEMENTED and verified. Ignore policy in place; repository is private; checkpoint pushed to `origin/chore/project-setup`.

#### 1. Feature name and purpose

Repository hygiene and privacy boundary: ensure no secret, machine-local, or generated file can be committed, and ensure the assessment material is not publicly published.

#### 2. Related Aptos requirement

Supported indirectly. `PROJECT.md` §10 requires the work to be kept private and the submission to contain no secrets; Aptos's coding guidelines forbid sharing the problem statement or solution publicly. `CONVENTIONS.md` §1 rule 6 and §4 forbid committing secrets, `.env`, local databases, build output, and test artifacts, and forbid pushing the solution to a public repository.

#### 3. Business/engineering problem being solved

Two risks: (a) accidentally committing credentials or local state — `.env` files, SQLite terminal databases, PostgreSQL volumes, coverage/`dist` output — which would leak secrets and make history hard to audit; (b) publishing the confidential assessment material. Both are cheap to prevent with an explicit ignore policy and a visibility check.

#### 4. Files created or modified

| File | Change |
|---|---|
| `.gitignore` | Created. Grouped ignore policy with comments explaining each group. |
| `IMPLEMENTATION_LOG.md` | Created (this document). |
| `TODO.md` | T001 status updated to blocked with the privacy evidence (see Section H for the exact commit). |

No application files were created.

#### 5. Responsibility of each part

`.gitignore` is the single repository-wide policy: it is the only mechanism that decides what can enter history. The rules are grouped so a reviewer can audit intent:

| Group | Patterns | Why |
|---|---|---|
| Environment and credentials | `.env`, `.env.*`, `!.env.example`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `secrets/` | Real values never enter Git; `.env.example` is explicitly re-included because it holds only safe local defaults required by `STACK.md` §10 |
| Dependencies | `node_modules/`, `.npm/`, `.pnpm-store/`, `.yarn/` | Reproducible from the committed lockfile only |
| Build output | `dist/`, `build/`, `out/`, `*.tsbuildinfo` | Generated by the compiler; `STACK.md` forbids committing it |
| Test/coverage artifacts | `coverage/`, `.nyc_output/`, `*.lcov`, `junit.xml`, `test-results/`, `vitest-report/`, `reports/` | Machine-generated results, not sources |
| Logs | `logs/`, `*.log`, `npm-debug.log*` | May contain identifiers or payload fragments |
| Local databases | `*.sqlite`, `*.sqlite3`, `*.sqlite-journal`, `*.sqlite-wal`, `*.sqlite-shm`, `*.db`, plus their journal/WAL/SHM siblings, `pos-simulator/data/`, `pos-simulator/leases/` | The POS simulator's SQLite file is per-machine state, and its WAL/SHM files must never be split from it |
| Docker volumes | `pgdata/`, `postgres-data/`, `docker-volumes/` | Bind-mounted database data is local state |
| Harness output | `harness/output/`, `harness/tmp/`, `tmp/`, `.tmp/`, `*.csv.gz` | Generated fixtures/dumps stay out of history; the harness *code* stays tracked |
| Tooling/OS noise | `.freebuff/`, `.DS_Store`, `Thumbs.db`, `.idea/`, `.vscode/`, `*.swp` | Local editor and Desktop-project markers, not project content |

#### 6. Complete execution flow

There is no runtime flow. The policy acts at two points: `git add` (an ignored path is not staged unless forced) and `git status` (ignored paths are not reported as untracked). Verification uses `git check-ignore -v --no-index <path>` per representative path, which prints the exact `.gitignore` line responsible. `--no-index` is used so the check tests the patterns rather than only paths that happen to exist.

#### 7. Business rules and validation logic

- Anything a human could reasonably consider a secret or local state must be ignored.
- `.env.example` must remain tracked; therefore `!.env.example` follows `.env.*` (later rules win in Git).
- Ignored patterns must not shadow directories the project will genuinely need. A bare `data/` rule was deliberately **not** used because a future source directory could be named `data/`; instead `pos-simulator/data/` is targeted.
- A repo-wide keyword scan for credential-shaped strings was run over tracked files so the policy is not the only defence.

#### 8. Database operations

None. No database exists.

#### 9. Transaction boundaries

None in code. Git commits are the only atomic unit of change, and each commit here is a single logical change.

#### 10. Concurrency handling

Not applicable. No concurrent execution exists.

#### 11. Error handling and failure recovery

Not applicable. The relevant failure mode is process: if a secret were committed, the recovery would be history rewriting with explicit human approval, not a silent amend. No secret was committed.

#### 12. Important edge cases

| Edge case | Handling |
|---|---|
| `.env.example` matching `.env.*` | Negated with `!.env.example`; verified it is **not** ignored |
| SQLite WAL/SHM/journal companions | Explicit patterns for `-wal`, `-shm`, `-journal` so a checkpointed journal is never committed without its database |
| Case-insensitive filesystems (Windows, default macOS) | A file named `.ENV` would also be ignored on those filesystems because Git's matching is case-insensitive there; on Linux it would not. This is a known platform difference, not a defect for this repository |
| Fresh checkout on another machine | `node_modules/` and `dist/` are absent by design and must be recreated from the lockfile (once T002 adds it) |
| Reports that should be committed (T032) | `reports/` is ignored as generated output; the acceptance report must therefore live somewhere intentionally tracked (for example `docs/`), which the T032 record will state |
| `.freebuff/` project marker | Ignored; it is Desktop tooling state and its own nested `.gitignore` also excludes it |

#### 13. APIs or interfaces involved

None.

#### 14. Tests written and what they verify

No automated test framework exists yet (that is T005), so T001 was verified with explicit shell checks rather than unit tests. Section G records the exact commands and their actual output. This is consistent with `CONVENTIONS.md` §16: the TODO item is updated with a verification note, not a fabricated test result.

#### 15. Actual results

- 15 of 15 representative paths resolved to the intended rule; `.env.example` correctly **not ignored**.
- `git status --short` showed exactly one untracked file (`.gitignore`) before the commit — no generated files, no secrets.
- Tracked file set was the five project documents only.
- Repository visibility check initially returned `"private": false`, `"visibility": "public"` — **the privacy criterion failed** at that moment. After the owner changed visibility, the unauthenticated API check returns `404`, the expected response for a private repository.

#### 16. Architectural decisions and reasons

- **Plain `.gitignore` instead of a tool-generated one:** explicit, reviewable groups with reasons, so a reviewer can see *why* each pattern exists.
- **Ignore by directory, not by broad glob, for project data:** avoids accidentally hiding future source files.
- **Use `git check-ignore -v --no-index` as the verification mechanism:** it proves the rule and the responsible line rather than relying on "it looks ignored".
- **Do not push while the repository is public:** `CONVENTIONS.md` §1 rule 6 and §4.1 forbid pushing the solution to a public repository. The checkpoint was therefore held locally until the owner changed visibility; it was pushed afterwards. The public window that existed before that change is recorded in Section I.1 as an owner-assessed risk.

### C.2 T002 — Node.js runtime and npm package-manager pin

**Status:** IMPLEMENTED and verified.

#### 1. Feature name and purpose

Pin the supported Node.js runtime and npm package manager, and create the npm manifest plus committed lockfile that every later task builds on.

#### 2. Related Aptos requirement

`STACK.md` §1.1 requires Node.js 24 LTS, an `.nvmrc` containing `24`, npm with a committed `package-lock.json`, and `npm ci` in CI and Docker builds. ADR-002's consequences require pinning Node 24 and resolving exact package versions once.

#### 3. Engineering problem being solved

Without a pinned runtime and lockfile, a reviewer or container could build on a different Node line (Node 26 was explicitly rejected in ADR-002) or resolve a different dependency graph, so behaviour and test results would not be reproducible. The lockfile is also the exact input Docker images install from with `npm ci`.

#### 4. Files created or modified

| File | Change |
|---|---|
| `.nvmrc` | New. Contains `24`. |
| `package.json` | New. Package identity, `private: true`, `license: UNLICENSED`, `engines.node`, `packageManager`. |
| `package-lock.json` | New, generated by npm. `lockfileVersion: 3`, root package only, no dependencies. |

No source file, dependency, or script was added; those belong to T003–T005.

#### 5. Responsibility of each file

- `.nvmrc` is the single version-manager input (`nvm use`, `fnm use`), so a human checkout selects Node 24 without reading documentation.
- `package.json` declares the package identity (`aptos-p2-pos-ledger`), `private: true` so an accidental `npm publish` cannot push assessment code to a registry, `license: UNLICENSED`, the supported runtime `>=24.0.0 <25.0.0`, and the package-manager pin `npm@12.0.2`.
- `package-lock.json` records the resolved dependency graph that `npm ci` installs. Today it describes only the root package, so it is small and reviewable; it grows when T003+ add dependencies.

#### 6. Complete execution flow

1. `npm install --package-lock-only --no-audit --no-fund` reads `package.json`, resolves the graph (currently empty), and writes `package-lock.json` **without** creating `node_modules`.
2. `npm ci` later reads only the lockfile and installs exactly that graph; it fails if `package.json` and the lockfile disagree, which is how drift is caught.
3. Future Docker/CI builds use `npm ci` per `STACK.md` §1.3.

#### 7. Business rules and validation logic

- The supported runtime is expressed twice on purpose: `.nvmrc` for humans/tooling, `engines.node` for npm. They must stay consistent.
- The lockfile must be committed and never hand-edited.
- No dependency may be added without an explicit job (`STACK.md` §1.4).

#### 8. Database operations

None.

#### 9. Transaction boundaries

None. The only atomic unit here is the Git commit.

#### 10. Concurrency handling

Not applicable; no concurrent execution exists.

#### 11. Error handling and failure recovery

If the lockfile is absent or out of sync, `npm ci` fails with a clear error instead of resolving a new graph. If the runtime is outside `engines`, npm warns by default; `engine-strict` is deliberately not enabled at this stage because it would be configured together with the environment validation in T007.

#### 12. Important edge cases

| Edge case | Handling |
|---|---|
| `npm init -y` default manifest | Avoided: defaults such as `main: index.js`, a placeholder failing `test` script, and an `ISC` license would all need immediate deletion and would misdescribe an unbuilt project |
| `node_modules` created by `npm ci` | Directory is empty and matched by the committed `node_modules/` ignore rule; it is never committed |
| Trailing newline in `.nvmrc` | Harmless; version managers trim it |
| npm prints machine-level config warnings | Warnings name `python`/`msvs_version` from the user's global npmrc; they are unrelated to this project and do not affect the lockfile |
| Node 26 accidentally used | `engines.node` documents the supported range; Docker images will pin Node 24 (T032/ADR-002) |

#### 13. APIs or interfaces involved

None. The manifest is a build-time contract, not a runtime interface.

#### 14. Tests written and what they verify

No test framework exists (T005), so verification is shell-based and recorded in Section G.4. Nothing is claimed as an automated test.

#### 15. Actual results

Recorded with commands and output in Section G.4: `node --version` returned `v24.19.0`; `npm --version` returned `12.0.2`; `.nvmrc` contains `24`; the lockfile was generated as `lockfileVersion: 3` with no dependencies; `npm ci` exited 0.

#### 16. Architectural decisions and reasons

- **Deliberate manifest instead of `npm init -y`:** the generated defaults would misdescribe the project and immediately need removal; a 12-line reviewed file is clearer.
- **`engines` + `packageManager` instead of Volta or `.tool-versions`:** both fields are npm-native, need no extra tool, and are visible to a reviewer reading only `package.json`.
- **No `"type": "module"` yet:** the module system is decided together with `tsconfig.json` in T003, including the emitted module format; adding it now would pre-empt that decision.
- **`--package-lock-only`:** produces the committed lockfile without creating `node_modules`, keeping the working tree clean and the commit free of installed trees.

### C.3 T003 — Strict TypeScript configuration

**Status:** IMPLEMENTED and verified.

#### 1. Feature name and purpose

Add the TypeScript compiler contract: strict type checking, an explicit source root and build output, and a first real source module that proves the configuration compiles.

#### 2. Related Aptos requirement

`STACK.md` §1.1 requires TypeScript in strict mode targeting a modern ECMAScript version supported by Node 24. `CONVENTIONS.md` §2 forbids weakening `strict`, `noImplicitAny`, `strictNullChecks`, or `noUncheckedIndexedAccess`, and forbids `any` in favour of `unknown` plus validation.

#### 3. Engineering problem being solved

A default `tsc` run is permissive: without `strictNullChecks` the compiler cannot distinguish a missing value from a present one, and without `noUncheckedIndexedAccess` array/record lookups silently claim to return a value. Both matter here — money and point amounts are `bigint`, optional references are normal in event payloads, and a mis-typed lookup would be a correctness bug, not a style issue. The output layout must also be fixed now so Docker images and imports are predictable.

#### 4. Files created or modified

| File | Change |
|---|---|
| `tsconfig.json` | New. Strict compiler options, `rootDir: src`, `outDir: dist`, declarations and source maps. |
| `src/shared/service-info.ts` | New. First source module: the service name constant used by logs and health responses. |
| `package.json` | `"type": "module"`, `build` and `typecheck` scripts, exact `devDependencies`. |
| `package-lock.json` | Regenerated with the pinned toolchain (TypeScript 5.9.3, `@types/node` 24.19.4). |

#### 5. Responsibility of each file

- `tsconfig.json` is the single compilation contract; no script may override its strictness flags.
- `src/shared/service-info.ts` is the first module of the `shared` layer from `STACK.md` §3. It holds the constant service label so later log/health code (T008, T032) does not hardcode strings.
- `package.json` scripts are thin wrappers: `typecheck` = `tsc -p tsconfig.json --noEmit`, `build` = `tsc -p tsconfig.json`.

#### 6. Complete execution flow

1. `npm run typecheck` type-checks every file matched by `include` (`src/**/*.ts`) without writing output.
2. `npm run build` compiles to `dist/`, mirroring the `src` tree, and emits `.js`, `.d.ts`, `.d.ts.map`, and `.js.map` per module. `noEmitOnError` means a failing build writes nothing.
3. Because `package.json` declares `"type": "module"` and the config uses `module: NodeNext`, emitted files are ESM and the runtime loads them with `import()`.

#### 7. Business rules and validation logic

Enabled options and why each is needed:

| Option | Purpose |
|---|---|
| `strict` | Enables `strictNullChecks`, `strictFunctionTypes`, `strictBindCallApply`, `noImplicitAny`, `noImplicitThis`, `useUnknownInCatchVariables` |
| `noUncheckedIndexedAccess` | Array/record reads yield `T \| undefined`, so lookups must be narrowed |
| `exactOptionalPropertyTypes` | `{ x: undefined }` is not the same as an absent `x`, which matters for event envelopes and patch-like inputs |
| `noImplicitOverride`, `noImplicitReturns`, `noFallthroughCasesInSwitch` | Remove silent behavioural mistakes in class hierarchies, branches, and switch statements |
| `verbatimModuleSyntax` | Type-only imports must be written `import type`, so runtime imports are intentional |
| `isolatedModules` | Every file is independently transpilable (Vitest and future tooling rely on this) |
| `forceConsistentCasingInFileNames` | Prevents case-only-rename breakage across Windows/macOS/Linux |
| `declaration`, `declarationMap`, `sourceMap` | Publish types and map stack traces back to source for audit/debug |

#### 8. Database operations

None.

#### 9. Transaction boundaries

None. Build output is not transactional; `noEmitOnError` prevents partial emission from a failed compile.

#### 10. Concurrency handling

Not applicable.

#### 11. Error handling and failure recovery

A type error fails `typecheck` and `build` with `file(line,col): error TSxxxx` and a non-zero exit, so CI and Docker builds stop (T032). Because stale `dist/` output can survive a failed compile, `noEmitOnError` plus the ignored `dist/` directory keep the committed tree honest.

#### 12. Important edge cases

| Edge case | Handling |
|---|---|
| Relative imports under `NodeNext` ESM | Must name the emitted `.js` extension (`./money.js`), not `.ts` or a bare path; this is a hard requirement of the chosen module mode and is now a project convention |
| `exactOptionalPropertyTypes` and generated/validated types | Zod-inferred types in T023 may need explicit `| undefined` on optional fields; the option is kept because the stricter model surfaces real envelope bugs |
| Index access on JSON payloads | `noUncheckedIndexedAccess` forces narrowing before use; raw payload access belongs behind validated schemas anyway |
| `dist/` committed by accident | Prevented by the `dist/` rule in `.gitignore`, confirmed by `git status` |
| Node 24 vs older `@types/node` | `@types/node` pinned to the 24.x line to match the runtime |

#### 13. APIs or interfaces involved

None. `SERVICE_NAME` is a plain exported constant.

#### 14. Tests written and what they verify

No test framework exists until T005, so verification used a deliberate negative probe: a temporary file in `src/` that must fail compilation, then removed. Section G.5 records the exact commands and output. This proves the options are active rather than merely present in JSON.

#### 15. Actual results

`npm run typecheck` exited 0 on the sample module. The probe failed with `TS2322` (`Type 'number | undefined' is not assignable to type 'number'`) and `TS2375` (`Type '{ label: undefined; }' is not assignable to type 'Options' with 'exactOptionalPropertyTypes: true'`), exit 2. After removing the probe, typecheck returned to exit 0. `npm run build` exited 0 and produced four files. `node -e "import('./dist/shared/service-info.js')..."` printed `runtime loaded: aptos-p2-pos-ledger`, proving the artifact is valid ESM.

#### 16. Architectural decisions and reasons

- **ESM (`"type": "module"` + `module: NodeNext`) rather than CommonJS.** The stack targets modern Node and every dependency in `STACK.md` (Fastify 5, `pg`, Zod, `better-sqlite3`) is loadable from ESM. The cost is mandatory `.js` suffixes on relative imports; the benefit is no legacy interop layer and a runtime that matches Node 24 semantics. This is a compilation-contract choice, not a change to any locked ADR.
- **`target`/`lib` = ES2023.** Node 24 supports it fully; ES2024 library additions are not needed yet, and keeping the lib conservative avoids depending on runtime features the assessment does not require.
- **`noUnusedLocals`/`noUnusedParameters` deliberately not enabled.** Later code will implement interfaces and framework callbacks with intentionally unused parameters; unused-variable policy belongs to ESLint in T004, where per-scope exceptions are expressible.
- **`skipLibCheck: true`.** Checks our code, not third-party declaration files; this is standard and avoids failing on dependency typings.
- **No path aliases.** `NodeNext` resolves relative paths natively; aliases would require runtime resolution beyond `tsc` and complicate Docker builds for little gain at this size.
- **Declarations and source maps enabled.** Financial and event code must be traceable, and a reviewer should be able to follow a stack trace to the original line.

### C.4 T004 — Formatting and linting

**Status:** IMPLEMENTED and verified.

#### 1. Feature name and purpose

One formatting style and one static-analysis gate over the whole repository, so review diffs contain logic rather than whitespace and conventions such as "no `any`" are enforced by tooling instead of memory.

#### 2. Related Aptos requirement

`CONVENTIONS.md` §5 requires Prettier as the only formatter, ESLint passing, and no globally disabled rules; §2 forbids `any`, `@ts-ignore`, and `var`. `STACK.md` §1.4 lists `eslint` + TypeScript ESLint and Prettier as required dependencies.

#### 3. Engineering problem being solved

Mixed formatting makes financial-code diffs hard to review, and rules like "integer money only" or "no `any`" are easy to violate accidentally. Type-aware lint rules catch a class of bugs a compiler alone does not: an unawaited promise inside a transaction path is exactly the sort of defect that would silently skip a commit or a compensating posting.

#### 4. Files created or modified

| File | Change |
|---|---|
| `eslint.config.js` | New. Flat config: `@eslint/js` recommended, `typescript-eslint` `recommendedTypeChecked`, `eslint-config-prettier` last. |
| `.prettierrc.json` | New. Single quotes, semicolons, trailing commas, print width 100, `endOfLine: lf`. |
| `.prettierignore` | New. Excludes `dist/`, `node_modules/`, `coverage/`, `package-lock.json`, `*.md`. |
| `.gitattributes` | New. `* text=auto eol=lf`, so the LF contract survives Windows checkouts. |
| `package.json` | Added `format`, `format:check`, `lint` scripts and exact devDependencies. |
| `package-lock.json` | Regenerated with the lint/format toolchain. |

#### 5. Responsibility of each file

- `eslint.config.js` is the single lint contract. TypeScript files get type-aware rules via the project service; plain JS files (including the config itself) are linted without type information so `eslint .` never fails on a file outside `tsconfig.json`.
- `.prettierrc.json` is the single formatting contract; no editor-specific config is committed.
- `.gitattributes` makes `endOfLine: lf` enforceable, because Git on Windows otherwise checks files out as CRLF and `prettier --check` would fail for reasons unrelated to the code.
- `package.json` scripts are thin wrappers so CI and Docker use the same commands a developer runs.

#### 6. Complete execution flow

1. `npm run format` rewrites files with Prettier, honouring `.prettierignore`.
2. `npm run format:check` reports any file that differs and exits non-zero, without writing.
3. `npm run lint` runs `eslint .`; the flat config ignores `dist/`, `node_modules/`, `coverage/`, applies JS recommendations everywhere, type-aware TS rules to `*.ts` via `parserOptions.projectService`, and disables type-aware rules for `*.js`.
4. `eslint-config-prettier` is applied last so no stylistic ESLint rule contradicts Prettier.

#### 7. Business rules and validation logic

| Rule | Setting | Reason |
|---|---|---|
| `@typescript-eslint/no-explicit-any` | `error` | `CONVENTIONS.md` §2 requires `unknown` + validation |
| `@typescript-eslint/consistent-type-imports` | `error` | `verbatimModuleSyntax` is on, so type-only imports must be explicit |
| `tseslint.configs.recommendedTypeChecked` | enabled | Includes `no-floating-promises`, `no-misused-promises`, `await-thenable` — the failure modes that matter in transactional code |
| Prettier `endOfLine` | `lf` | Consistent bytes across Windows/Linux and Docker |

#### 8. Database operations

None.

#### 9. Transaction boundaries

None.

#### 10. Concurrency handling

Not applicable. Lint and format runs are stateless and safe to run in parallel across a monorepo/CI matrix later.

#### 11. Error handling and failure recovery

The scripts exit non-zero on violations, so a future CI job or Docker build stage fails visibly. `format` is the recovery path for style failures; lint failures must be fixed in code, and any rule exception must be narrow and justified rather than a global disable (`CONVENTIONS.md` §5).

#### 12. Important edge cases

| Edge case | Handling |
|---|---|
| ESLint 10 with `typescript-eslint` 8.74 | Installed and verified working; `npm ls` shows one deduped `eslint@10.16.0` and no invalid peers |
| `eslint.config.js` is not part of `tsconfig.json` | JS files are linted with type-aware rules disabled, so `eslint .` does not fail on the config itself |
| Windows CRLF checkouts | `.gitattributes` forces LF; Prettier's `endOfLine: lf` then holds |
| Large prose documents | `*.md` is excluded from Prettier; reformatting the project documents would create a huge, meaningless diff |
| `package-lock.json` | Excluded; npm owns that layout |
| `dist/` and `node_modules/` | Ignored in both ESLint and Prettier so generated content never fails a check |

#### 13. APIs or interfaces involved

None. The scripts are the interface used by developers and future CI.

#### 14. Tests written and what they verify

No test framework exists until T005. T004 was verified with a negative probe placed in `src/` and removed afterwards, proving the type-aware rules fire rather than merely being declared. Section G.6 records the commands and output.

#### 15. Actual results

`npm run lint` exit 0, `npm run format:check` exit 0 (`All matched files use Prettier code style!`), `npm run typecheck` exit 0, `npm run build` exit 0. The probe failed with `@typescript-eslint/no-explicit-any` and `@typescript-eslint/no-floating-promises`, exit 1, then lint returned to 0 after removal.

#### 16. Architectural decisions and reasons

- **Type-aware linting enabled** (`recommendedTypeChecked`, not just `recommended`): it is the only way to get `no-floating-promises`, which directly protects the transactional paths this project depends on. The cost is a slower lint run and a requirement that linted TS files belong to the project service.
- **Flat config (`eslint.config.js`)** rather than `.eslintrc`: ESLint 9+ default, and it is plain ESM that can be reviewed like code.
- **Exceptions handled by scope, not by disabling rules** (`files: ['**/*.js']` with type-checking off) — this satisfies `CONVENTIONS.md` §5 while keeping `eslint .` meaningful.
- **`*.md` excluded from Prettier:** the project documents are long prose; formatting them would rewrite thousands of lines and obscure real changes.
- **`.gitattributes` added with T004:** without it the LF formatting contract is not actually enforceable on this Windows development machine.

### C.5 T005 — Unit testing with Vitest

**Status:** IMPLEMENTED and verified.

#### 1. Feature name and purpose

Add a headless unit-test runner with watch mode and v8 coverage, plus a first real test, so business rules can be proven by executed assertions instead of manual checking.

#### 2. Related Aptos requirement

`CONVENTIONS.md` §12 requires unit tests for pure policies and §16 requires passing checks before a task is done. `STACK.md` §1.4 lists Vitest as the test framework. `TODO.md` T005 requires `test`, `test:watch`, `test:coverage` and a passing sample test in headless mode.

#### 3. Engineering problem being solved

Until now every acceptance check was a shell command whose output a human had to interpret, and the project has no regression net. The money, business-day, gift-card and PN-counter rules coming in later tasks are pure functions that must be proven by assertions, and the harness needs a runner.

#### 4. Files created or modified

| File | Change |
|---|---|
| `src/shared/service-info.test.ts` | New. First unit test, colocated with the module under test. |
| `tsconfig.build.json` | New. Extends `tsconfig.json` and excludes `src/**/*.test.ts` from emitted output. |
| `package.json` | Added `test`, `test:watch`, `test:coverage`; `build` now uses `tsconfig.build.json`. |
| `package-lock.json` | Regenerated with `vitest` and `@vitest/coverage-v8` 5.1.2. |

#### 5. Responsibility of each file

- The test file verifies `SERVICE_NAME`: exact value and slug shape. It uses the real module rather than a re-declared constant.
- `tsconfig.build.json` keeps test files out of the production build while `tsconfig.json` still typechecks them (`npm run typecheck` covers tests).
- `package.json` scripts are the only interface: `test` = `vitest run` (headless, non-zero on failure), `test:watch` = `vitest`, `test:coverage` = `vitest run --coverage`.

#### 6. Complete execution flow

1. `npm test` runs `vitest run` once, discovers `*.test.ts` files, executes them, prints a summary, and exits non-zero on any failure — suitable for CI.
2. `npm run test:watch` starts the interactive watcher for local development.
3. `npm run test:coverage` runs once with the v8 provider and writes a report to `coverage/`, which is git-ignored, Prettier-ignored and ESLint-ignored.
4. Test files import the module under test with the `.js` specifier required by `NodeNext`; Vitest resolves it to the TypeScript source.

#### 7. Business rules and validation logic

- Tests live beside the module with a `.test.ts` suffix (`CONVENTIONS.md` §4).
- Tests must be deterministic: no wall-clock timing or randomness unless the scenario requires it (`CONVENTIONS.md` §12).
- `npm test` must work headlessly; it was executed with `CI=true` to prove it does not wait for input.
- Coverage must not be committed, so `coverage/` stays ignored in Git, ESLint and Prettier.

#### 8. Database operations

None. No test touches a database yet; PostgreSQL integration tests arrive with the migrations and the composition root.

#### 9. Transaction boundaries

None.

#### 10. Concurrency handling

Not applicable. Vitest's worker pool parallelises test files; the single file here has no shared state.

#### 11. Error handling and failure recovery

A failing assertion makes `vitest run` exit non-zero, which will fail a future CI job and Docker build stage. Watch mode reports failures without exiting so a developer iterates.

#### 12. Important edge cases

| Edge case | Handling |
|---|---|
| Tests emitted into `dist/` | Prevented by `tsconfig.build.json`; verified that `dist/` contains only `service-info.*` |
| Tests outside the typecheck | Avoided: `tsconfig.json` includes `src/**/*.ts`, which covers test files |
| `NodeNext` import specifiers in tests | `./service-info.js` resolves to the `.ts` source in Vitest; verified by the passing run |
| Watch mode hanging CI | `test` uses `vitest run`, which never watches; `CI=true` was set for the verification run |
| Coverage noise in Git | `coverage/` is ignored by Git, Prettier and ESLint |

#### 13. APIs or interfaces involved

None. The npm scripts are the interface.

#### 14. Tests written and what they verify

`src/shared/service-info.test.ts` contains two assertions: the service label is exactly `aptos-p2-pos-ledger`, and it is a trimmed lowercase hyphenated slug. These are small but real, and they establish the pattern that later policy tests will follow.

#### 15. Actual results

`CI=true npm test` → `1 passed (1)` files, `2 passed (2)` tests, exit 0. `npm run test:coverage` → exit 0 with 100% statements/branches/functions/lines on `service-info.ts`. `typecheck`, `lint`, `format:check` and `build` all exit 0; `dist/` contains only `service-info.{js,d.ts,js.map,d.ts.map}`.

#### 16. Architectural decisions and reasons

- **Colocated tests with a separate build config** rather than a `tests/` tree: `CONVENTIONS.md` §4 allows either, and colocation keeps a module's proof next to it. The cost — tests inside `src/` — is paid by `tsconfig.build.json`, which keeps them out of `dist/`.
- **No `vitest.config.ts` yet.** Defaults already discover `src/**/*.test.ts` and use the v8 coverage provider; adding a config file now would create a file outside `tsconfig.json` that ESLint's type-aware mode could not resolve, for no behaviour change. A config will be added when integration tests need setup files or timeouts.
- **`vitest` and `@vitest/coverage-v8` pinned exactly** like every other tool, so a reviewer gets the same results.
- **Non-watch `test` script:** the acceptance criterion is a headless run, so the default script must never hang a pipeline.

### C.6 T006 — Source directory skeleton

**Status:** IMPLEMENTED and verified.

#### 1. Feature name and purpose

Establish the documented layer boundaries physically, so the next tasks place code in the right place and a reviewer can see where each component belongs.

#### 2. Related Aptos requirement

`STACK.md` §3 fixes the layer structure and the dependency direction; `CONVENTIONS.md` §3 requires DDD boundaries with dependency inversion and forbids over-engineering; `TODO.md` T006 requires only the directories needed initially and no purposeless placeholder folders.

#### 3. Engineering problem being solved

A modular monolith only stays modular if the boundaries exist before the code. Creating them late means business logic ends up in the HTTP adapter or SQL leaks into domain code, which is exactly the failure `STACK.md` §3 is written to prevent.

#### 4. Files created or modified

| File | Change |
|---|---|
| `src/README.md` | New. The layer map: directory purposes, dependency-direction table, module ownership, directory policy. |
| `src/bootstrap/README.md` | New. Composition-root responsibilities and rules. |
| `src/api/README.md` | New. HTTP adapter responsibilities and rules. |
| `src/workers/README.md` | New. Worker responsibilities and rules. |
| `src/modules/README.md` | New. Module-internal layer structure and port/transaction rules. |
| `migrations/README.md` | New. Migration naming, immutability, and runner contract. |

No source file, dependency, or script was added or changed.

#### 5. Responsibility of each file

- `src/README.md` is the single map. It lists every directory that may exist in `src/`, states which layer may depend on which, and records the directory policy (a directory appears with its first real file).
- The four layer READMEs state what will be built there and what is forbidden there, so a future task cannot plausibly put SQL in `api/` or Fastify in `domain/` "because it was unclear".
- `migrations/README.md` fixes the SQL naming and immutability rules before any migration exists, so T011/T012 start from a convention instead of inventing one under time pressure.

#### 6. Complete execution flow

There is no runtime flow. The skeleton is structure plus documentation; the npm gates run exactly as before.

#### 7. Business rules and validation logic

- Layer dependency direction from `STACK.md` §3 is written down as an explicit allow/forbid table.
- A module folder is created with its first real implementation. Empty per-module trees are not committed.
- Tests stay colocated (`*.test.ts`), so `tests/` is deliberately not created.

#### 8. Database operations

None. `migrations/` holds documentation only; the first migration arrives with T012.

#### 9. Transaction boundaries

None in code. The module README records the rule that an application use case owns the transaction and passes transaction-scoped repositories to collaborators.

#### 10. Concurrency handling

Not applicable.

#### 11. Error handling and failure recovery

Not applicable to structure. The documented boundary rules are the preventive control for the failure mode where SQL or HTTP concerns leak into domain logic.

#### 12. Important edge cases

| Edge case | Handling |
|---|---|
| Git cannot track empty directories | Placeholder `.gitkeep` files were rejected; each created directory contains real boundary documentation instead of an empty marker |
| 13 planned modules × 4 layers = 52 empty directories | Deliberately not created; module trees appear with their first implementation |
| `tests/` tree suggested by `STACK.md` §3 | Not created, because `CONVENTIONS.md` §4 allows colocated tests and T005 adopted colocation; the choice is recorded in `src/README.md` |
| `pos-simulator/` and `harness/` | Deferred to Phase 3 and Phase 11; creating them now would be placeholders |
| Import-boundary enforcement | Documented and review-enforced now; a lint rule over zero module files would prove nothing, so it is added when the first module lands |

#### 13. APIs or interfaces involved

None.

#### 14. Tests written and what they verify

No new tests: the skeleton contains no behaviour. The existing suite and all gates were re-run to prove the layout did not disturb the build (Section G.8).

#### 15. Actual results

`find src migrations -type d` shows `src`, `src/api`, `src/bootstrap`, `src/modules`, `src/shared`, `src/workers`, `migrations`. `npm test` 2/2 passing, `lint`, `format:check` and `typecheck` all exit 0.

#### 16. Architectural decisions and reasons

- **Boundary documentation instead of empty folders:** the task forbids purposeless placeholders, and 52 empty directories would be exactly that. Each directory that exists now has a documented purpose.
- **`src/README.md` as the single map:** one authoritative file is easier to keep true than six overlapping ones, and it is the file a new agent reads first.
- **`migrations/` created now with its conventions:** the directory is on the critical path (T011/T012) and its immutability rule is easiest to state before pressure arrives.
- **Deferring `pos-simulator/`, `harness/`, `tests/`:** each belongs to a later phase or was replaced by colocation; creating them now would add directories nothing writes to.

### C.7 T007 — Environment configuration validation

**Status:** IMPLEMENTED and verified.

#### 1. Feature name and purpose

One validated environment contract for every process role, loaded once at startup, so a missing or malformed setting fails before any pool, server, or worker exists.

#### 2. Related Aptos requirement

`STACK.md` §1.1 requires Zod at the boundary and §9 requires validated configuration; `CONVENTIONS.md` §16 requires that no secret is logged or committed. The environment values themselves come from `STACK.md` §2 (API ports per replica) and §5.8 (bounded batches).

#### 3. Engineering problem being solved

Without a contract, `process.env.DATABASE_URL` is `string | undefined` everywhere, secrets are read in several places, and a typo like `API_PORT=eighty` surfaces as a confusing socket error minutes later. A single fail-fast parse removes that class of startup failure and keeps secret handling in one auditable place.

#### 4. Files created or modified

| File | Change |
|---|---|
| `src/bootstrap/config/app-config.ts` | New. Zod schema, `AppConfig` type, `ConfigurationError`, `loadConfig`. |
| `src/bootstrap/config/app-config.test.ts` | New. 12 tests covering defaults, mapping, failures, and secret redaction. |
| `.env.example` | New. Safe local placeholders that pass the same schema; documented as development-only. |
| `package.json` / `package-lock.json` | `zod` 4.6.7 added as a runtime dependency, pinned exactly. |

#### 5. Responsibility of each file

- `app-config.ts` owns the only read of environment variables in the system. It exposes `loadConfig(source = process.env)` so tests can pass an explicit environment instead of mutating the real one.
- `AppConfig` is `readonly` and the returned object is frozen, so configuration cannot drift at runtime.
- `ConfigurationError` carries the per-variable `issues` array and a message that names variables and reasons only.

#### 6. Complete execution flow

1. A process entry point (T032 for the API, T040 for the worker) calls `loadConfig()` before creating any dependency.
2. Zod `safeParse` validates the whole environment and collects every issue.
3. On failure, `ConfigurationError` is thrown with one line per variable, and the process exits non-zero without opening a database connection.
4. On success, the parsed values are mapped to camelCase and frozen into `AppConfig`.

#### 7. Business rules and validation logic

| Variable | Rule | Why |
|---|---|---|
| `NODE_ENV` | one of `development`, `test`, `production`; default `development` | Production-only behaviours must be explicit |
| `LOG_LEVEL` | `fatal`\|`error`\|`warn`\|`info`\|`debug`\|`trace`\|`silent`; default `info` | Invalid level would silently break logging |
| `DATABASE_URL` | required; protocol must be `postgres:`/`postgresql:` | The stack has exactly one authoritative database (ADR-003) |
| `API_HOST` | non-empty; default `0.0.0.0` | Container binding; local dev overrides to loopback |
| `API_PORT` | integer 1–65535; default `3001` | `api-a` port from `STACK.md` §2 |
| `TERMINAL_TOKEN_SECRET` | required, ≥ 32 characters | Short secret material is a real weakness |
| `LEASE_HMAC_SECRET` | required, ≥ 32 characters | Signs offline lease tokens (ADR-015) |
| `BATCH_MAX_EVENTS` | integer 1–5000; default `500` | Bounds a processing transaction (`STACK.md` §5.8) |
| `BATCH_MAX_BYTES` | integer 1024–10485760; default `1048576` | Bounds request body size (1 MiB) |

#### 8. Database operations

None yet. `DATABASE_URL` is validated but not used until T010 creates the pool.

#### 9. Transaction boundaries

None.

#### 10. Concurrency handling

Configuration is parsed once per process before any concurrency exists; the frozen object is safe to share across async work.

#### 11. Error handling and failure recovery

All issues are reported at once rather than one per restart, so a misconfigured deployment is fixed in a single pass. Messages contain variable names and reasons only: no value is interpolated, so a logged startup error cannot leak a secret. The process-level exit is T032's responsibility; the loader's job is to throw instead of returning partial configuration.

#### 12. Important edge cases

| Edge case | Handling |
|---|---|
| Secret appearing in an error message | Never: Zod's messages are static and the loader interpolates only variable names; asserted by a test |
| `BATCH_MAX_EVENTS=0` or a huge value | Rejected by range checks; a zero bound would make ingestion accept nothing |
| `70000` or `eighty` as a port | Rejected by the integer/range check |
| `.env.example` drifting from the schema | Checked by running the built loader against the example file with `node --env-file` |
| Someone expecting `dotenv` | Not added: Node 24 and Docker Compose both inject variables, so no extra dependency is needed |
| Partially valid environment | Rejected as a whole; there is no "best effort" configuration |

#### 13. APIs or interfaces involved

`loadConfig(source?: NodeJS.ProcessEnv): AppConfig` and `ConfigurationError` (with `issues: readonly string[]`). No HTTP surface.

#### 14. Tests written and what they verify

`src/bootstrap/config/app-config.test.ts` (12 tests): documented defaults; env-to-camelCase mapping and coercion; frozen result; all missing required variables reported together; non-PostgreSQL URL rejected; malformed URL rejected; out-of-range port rejected; non-numeric port rejected; unknown log level rejected with allowed values named; short secrets rejected without echoing the value; batch bounds rejected; `ConfigurationError` type and message shape.

#### 15. Actual results

`npm test` → `Test Files 2 passed (2)`, `Tests 14 passed (14)` (12 new plus the 2 existing), exit 0. Running the built loader with an empty environment printed a `ConfigurationError` listing `DATABASE_URL`, `TERMINAL_TOKEN_SECRET`, and `LEASE_HMAC_SECRET`. Running `node --env-file=.env.example` with the built loader produced `{"nodeEnv":"development","logLevel":"debug","apiPort":3001,"batchMaxEvents":500,"batchMaxBytes":1048576}`. Prettier initially flagged `app-config.ts`; formatting was applied and every gate re-run clean.

#### 16. Architectural decisions and reasons

- **Configuration lives in `bootstrap`, not `shared`:** it is an input to the composition root, and `shared` must not read the environment. The module exports a pure function that takes a source, so tests need no `process.env` mutation.
- **Zod 4 as a runtime dependency:** required by `STACK.md` §1.1 and already the boundary validator for HTTP and event payloads later.
- **camelCase `AppConfig` instead of passing `process.env` around:** domain code cannot accidentally read a secret or an unvalidated value.
- **Frozen object:** prevents accidental reassignment of a shared singleton; `readonly` alone is a compile-time promise.
- **Secrets must be ≥ 32 characters:** a short HMAC key is a genuine weakness in the lease-signing scheme, not a formatting preference.
- **No `dotenv`:** Node's `--env-file` and Compose both supply variables; adding a parser would duplicate the runtime's own feature.

### C.8 T008 — Structured application logging

**Status:** IMPLEMENTED and verified.

#### 1. Feature name and purpose

One JSON logger for every process role, with stable base fields, request/correlation identifiers, and redaction of credentials so logs can be shipped and read without leaking terminal bearer tokens or signed lease tokens.

#### 2. Related Aptos requirement

`STACK.md` §1.1 requires Fastify's Pino logger with structured JSON and no secrets or raw terminal tokens; §2.1 requires worker health visibility; `CONVENTIONS.md` §13 requires structured logs with `requestId`/`correlationId` and the listed identifiers, and forbids logging bearer tokens, lease tokens, or card credentials. `PROJECT.md` §8 lists auditability and safe logging.

#### 3. Engineering problem being solved

Offline POS traffic is retried and reconciled, so the same batch appears in many log lines; without a correlation ID and structured fields an incident cannot be reconstructed. At the same time, the authorization header and the signed lease token are exactly the values an engineer is tempted to log while debugging — redaction makes that harmless rather than relying on discipline.

#### 4. Files created or modified

| File | Change |
|---|---|
| `src/shared/logging/log-levels.ts` | New. `LOG_LEVELS` tuple and `LogLevel` type. |
| `src/shared/logging/logger.ts` | New. `createLogger`, `REDACT_PATHS`, `createRequestLogger`, `newRequestId`. |
| `src/shared/logging/logger.test.ts` | New. 9 tests. |
| `src/bootstrap/config/app-config.ts` | Uses the shared `LOG_LEVELS` instead of a duplicated literal list; re-exports `LogLevel`. |
| `package.json` / `package-lock.json` | `pino` 10.4.0 added as a runtime dependency. |

#### 5. Responsibility of each file

- `log-levels.ts` is the single vocabulary for levels, imported by both the environment schema and the logger factory, so the two cannot drift.
- `logger.ts` owns record shape (`service`, `env`, ISO time), redaction paths, and the request-context child-logger contract. Nothing else constructs a Pino instance.
- The test file captures real serialized output through an injected `Writable` stream, so assertions read the same bytes a log shipper would.

#### 6. Complete execution flow

1. A process entry point loads validated configuration (T007) and calls `createLogger({ level, environment })` once.
2. Per request or batch, `createRequestLogger(root, { requestId, correlationId?, terminalId?, storeId?, batchId? })` returns a child logger with those fields bound; absent fields are omitted rather than logged as `undefined`.
3. Each log call serializes to one JSON line; the redactor removes configured paths before serialization.

#### 7. Business rules and validation logic

| Concern | Rule |
|---|---|
| Output format | Always newline-delimited JSON; no pretty-printer dependency |
| Base fields | `service`, `env`, ISO-8601 `time` (no hostname/PID noise) |
| Redacted paths | `authorization`, `cookie`, `password`, `secret`, `token`, `leaseToken`, `terminalToken`, plus `req.headers.authorization`, `req.headers.cookie`, `req.headers["x-terminal-token"]`, plus one-level wildcards `*.authorization`, `*.password`, `*.secret`, `*.token`, `*.leaseToken`, `*.terminalToken` |
| Censor | Constant `[REDACTED]` so filtering is reliable |
| Level | From configuration; `silent` supported |

#### 8. Database operations

None.

#### 9. Transaction boundaries

None. Logging never participates in a database transaction and must not throw into a business path.

#### 10. Concurrency handling

Pino serialises writes per destination and the root logger is immutable; child loggers share the destination safely across concurrent async work. Request-scoped fields live on the child, never on shared mutable state.

#### 11. Error handling and failure recovery

Redaction is applied by the logger, not by callers, so a forgotten field name cannot leak a token that matches a configured path. The test suite covers the three shapes credentials actually take (top-level fields, HTTP headers, nested lease objects).

#### 12. Important edge cases

| Edge case | Handling |
|---|---|
| Secret nested one level deep (`lease.leaseToken`) | Covered by `*.leaseToken`; the surrounding object stays readable |
| Wildcards hiding useful data | Only credential field names are wildcarded, not whole subtrees |
| `undefined` optional context | Omitted by `createRequestLogger` |
| Pretty logs in development | Not baked in; JSON can be piped to any formatter without changing payloads |
| `x-terminal-token` header | Explicit path, because bracket notation is required for the hyphenated header name |
| Logger used by worker processes | Same factory; no HTTP dependency in the module |

#### 13. APIs or interfaces involved

`createLogger(settings, destination?)`, `createRequestLogger(parent, context)`, `newRequestId()`, `REDACT_PATHS`, `REDACTED`. No HTTP surface; Fastify integration happens in T032 using this factory's settings.

#### 14. Tests written and what they verify

`src/shared/logging/logger.test.ts` (9 tests): JSON record shape with base fields and ISO time; level filtering; top-level credential redaction (`authorization`, `token`, `password`, `leaseToken`); HTTP header redaction while keeping safe headers; nested lease token redaction with the object preserved; request-context binding; omission of absent context fields; redaction preserved on child loggers; UUID-shaped unique request IDs.

#### 15. Actual results

`npm test` → `Test Files 3 passed (3)`, `Tests 23 passed (23)`. A built-logger demo printed:

```json
{"level":30,"time":"2026-12-04T18:42:44.786Z","service":"aptos-p2-pos-ledger","env":"demo","batchId":"b-1","token":"[REDACTED]","lease":{"leaseToken":"[REDACTED]"},"msg":"batch accepted"}
```

During implementation `npm run typecheck` failed with `TS2304: Cannot find name 'LogLevel'` in `app-config.ts` while all tests still passed, because Vitest transpiles without type checking. The stale reference was fixed by importing the type, and every gate was re-run clean.

#### 16. Architectural decisions and reasons

- **Logger lives in `shared`, not `bootstrap`:** both the API and worker processes need it, and `shared` may not import from `bootstrap`. Configuration therefore passes a plain `{ level, environment }` object rather than the `AppConfig` type.
- **Log levels defined in `shared`:** avoids a circular dependency and a duplicated literal list between the schema and the logger.
- **Redaction by path, not by call-site discipline:** the failure mode (a token in a log line) is irreversible, so the control belongs in the logger.
- **No `pino-pretty`:** structured JSON is the requirement; development readability can be achieved by piping, without adding a runtime dependency or changing payloads.
- **No `hostname`/`pid` base fields:** this system runs many containers; service/env/time plus correlation IDs are more useful, and host noise makes records harder to compare.

---

### C.9 T009 — PostgreSQL service, bounded pool and SQL migration runner

**Status:** IMPLEMENTED and verified.

#### 1. Feature name and purpose

A reproducible local PostgreSQL 18 datastore, exactly one bounded connection pool per process, and the single migration runner that owns schema history. Together they make every later schema task a matter of adding a SQL file rather than inventing data-access plumbing under time pressure.

#### 2. Related Aptos requirement

`STACK.md` §1.1 (PostgreSQL 18.x, `pg` 8.x with pooling, plain SQL migrations and one runner), §1.3 and §10 (Compose service with a persistent named volume and health check), §2 (one pool per role, graceful shutdown), `CONVENTIONS.md` §7 (parameterised SQL, one client per transaction, release in `finally`, preserve the original error), ADR-018 (no ORM), and `TODO.md` T009.

#### 3. Engineering problem being solved

Three failures had to be made impossible before any table existed: schema drift between machines, an unbounded connection count that exhausts PostgreSQL under load, and multi-statement writes that silently lose atomicity because each statement went through `pool.query` instead of one client.

#### 4. Files created or modified

| File | Change |
|---|---|
| `compose.yaml` | New. `postgres` service: `postgres:18.7-alpine`, env-overridable credentials, port mapping, `postgres-data` named volume at `/var/lib/postgresql`, `pg_isready` health check, `restart: unless-stopped`. |
| `src/shared/db/database.ts` | New. `Database` class: bounded pool, `withConnection`, `withTransaction`, `checkHealth`, idempotent `close`. |
| `src/shared/db/migrations.ts` | New. `loadMigrationFiles`, `checksumOf`, `runMigrations`, `MigrationError`, `MIGRATION_ADVISORY_LOCK_KEY`. |
| `src/shared/db/database.integration.test.ts` | New. 8 tests against a real PostgreSQL server. |
| `src/shared/db/migrations.test.ts` | New. 8 discovery, naming, ordering and checksum tests. |
| `src/bootstrap/database.ts` | New. `databaseSettingsFrom`, `openDatabase`, `ProcessRole` — configuration-to-pool wiring. |
| `src/bootstrap/database.test.ts` | New. 5 tests for mapping, role labels, overrides and lifecycle. |
| `src/bootstrap/migrate.ts` | New. Migration CLI entry point; prints a JSON report and sets a non-zero exit code on failure. |
| `src/bootstrap/config/app-config.ts` | Added `DATABASE_POOL_MAX` and `DATABASE_STATEMENT_TIMEOUT_MS` to the schema, `AppConfig` and mapping. |
| `src/bootstrap/config/app-config.test.ts` | Updated the defaults assertion; added override and out-of-range cases (13 tests). |
| `package.json` | Added `pg` 8.23.1, `@types/pg` 8.23.1 and the `db:migrate` script. |
| `.env.example` | Documented the pool size, statement timeout and optional `POSTGRES_PORT`. |
| `migrations/README.md` | Rewritten for the implemented runner: history table, checksums, advisory lock, per-file transaction, timeout handling. |
| `src/README.md` | Documented `shared/db/` ownership (pool and runner) versus module repositories. |

#### 5. Responsibility of each file

- `compose.yaml` is the only definition of the local datastore. The volume path is the PostgreSQL 18 layout (`/var/lib/postgresql`); the pre-18 path `/var/lib/postgresql/data` makes the 18 image refuse to start, so the comment states why.
- `src/shared/db/database.ts` owns pool construction and session discipline. It does not know any table.
- `src/shared/db/migrations.ts` owns migration discovery, hashing, locking and history. It does not know any domain table.
- `src/bootstrap/database.ts` is the composition root: configuration in, pool out. Business modules never read environment variables.
- `src/bootstrap/migrate.ts` is an executable adapter around the runner so migrations never run inside an API or worker process.

#### 6. Complete execution flow

1. `docker compose up -d postgres` pulls `postgres:18.7-alpine`, creates the `postgres-data` volume and the project network, starts the container, and polls `pg_isready -U $POSTGRES_USER -d $POSTGRES_DB` every 5 s until it reports healthy.
2. `npm run db:migrate` compiles the project and runs `dist/bootstrap/migrate.js`.
3. The CLI loads `.env` when present (`--env-file-if-exists`), validates the environment with `loadConfig`, and creates a logger and one pool labelled `aptos-p2-pos-ledger:migrate`.
4. `runMigrations` loads and validates the migration files, checks out one client, takes the session advisory lock, and disables `statement_timeout` for that session.
5. It creates `schema_migrations` if absent and reads the recorded versions and checksums.
6. Every recorded version that still exists on disk is checksum-compared; any mismatch aborts the run before a single statement is applied.
7. Each pending file runs as `BEGIN` → file SQL → history `INSERT` → `COMMIT`. A failure rolls back that file only.
8. The session's original `statement_timeout` is restored, the advisory lock is released, the client returns to the pool, the pool closes, and the JSON report is logged.

#### 7. Business rules and validation logic

- File names must match `^\d{14}_[a-z0-9]+(_[a-z0-9]+)*\.sql$`; any other `.sql` file aborts the run instead of being ignored, because a mis-typed name would otherwise silently never run.
- Two files sharing a version abort the run.
- Migration order is timestamp order, never directory order.
- Line endings are normalised to LF before hashing and execution, so a Windows checkout is not mistaken for an edited migration.
- An applied migration's SHA-256 is immutable; editing one aborts the run (`MIGRATION_CHECKSUM_MISMATCH`).
- `DATABASE_POOL_MAX` is 1–100 (default 10) and `DATABASE_STATEMENT_TIMEOUT_MS` is 0–300 000 (default 5 000). `0` disables the statement cap.
- The pool refuses to construct below one connection.

#### 8. Database operations

`schema_migrations` DDL (created by the runner, not by a migration, so a fresh database can be migrated):

```sql
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  checksum CHAR(64) NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  execution_ms INTEGER NOT NULL CHECK (execution_ms >= 0),
  applied_by TEXT NOT NULL DEFAULT current_user
);
```

Session statements: `pg_advisory_lock($1)` / `pg_advisory_unlock($1)` on key `8675309`, `current_setting('statement_timeout')`, and `set_config('statement_timeout', $1, false)` — all parameterised. `SELECT 1` is the readiness probe. Column types are real: `TIMESTAMPTZ` for instants, `CHAR(64)` for the SHA-256, `INTEGER` for duration.

#### 9. Transaction boundaries

| Boundary | Contents | Reason |
|---|---|---|
| One migration file | its DDL/DML + its `schema_migrations` row | A failed file leaves neither schema changes nor a history record, so it can be fixed and re-run |
| Application transaction | whatever the caller passes to `withTransaction` | One client per transaction; `pool.query` is never used mid-transaction |

The run as a whole is deliberately **not** one transaction: applied files are immutable and recorded individually, so a later failure must not roll back work that another environment may already have observed. The advisory lock, not a global transaction, is what prevents concurrent duplication.

#### 10. Concurrency handling

- A session-level advisory lock serialises runners. The lock is released explicitly and, if the connection drops, by PostgreSQL when the session ends.
- The pool is bounded per process, so N API replicas cost at most N × `DATABASE_POOL_MAX` sessions.
- `close()` is idempotent and lets in-flight sessions finish before resolving.
- No in-process mutex is used for anything correctness-critical.

#### 11. Error handling and failure recovery

- `MigrationError` carries a stable `code`: `MIGRATION_DIRECTORY_UNREADABLE`, `MIGRATION_FILE_NAME_INVALID`, `MIGRATION_VERSION_DUPLICATE`, `MIGRATION_CHECKSUM_MISMATCH`, `MIGRATION_FAILED`.
- A failing migration rolls back, logs the rollback failure separately if that also fails, and rethrows the original error with the file name attached.
- The CLI returns exit code 1 on any failure and 0 on success, so a Compose or CI step can gate on it.
- A configuration error is reported as its variable list on stderr (the logger needs validated configuration); it never prints values.
- `checkHealth` converts a connection or query failure into `{ ok: false, error }` instead of throwing, which is what the T016 readiness endpoint needs.

#### 12. Important edge cases

| Edge case | Handling |
|---|---|
| PostgreSQL 18 data directory moved | Volume mounts at `/var/lib/postgresql`; the pre-18 path makes the container exit |
| Two runners start together | Session advisory lock; the second waits, then finds the files applied |
| Applied migration edited | Checksum comparison aborts before applying anything |
| CRLF checkout on Windows | LF normalisation before hashing and execution |
| Migration missing on disk but recorded | Reported as `unknownAppliedVersions` and warned, not silently treated as pending |
| Long DDL versus app statement timeout | Migration session sets `statement_timeout = 0`, restores the previous value afterwards |
| Failed rollback | Secondary error logged; the original exception is still what propagates |
| `close()` called twice (signal handler + `finally`) | Second call is a no-op |
| Missing `.env` | Fail-fast configuration error naming the missing variables |

#### 13. APIs or interfaces involved

`new Database(settings, logger)`, `database.withConnection(work)`, `database.withTransaction(work)`, `database.checkHealth()`, `database.close()`, `database.pool`; `loadMigrationFiles(directory)`, `checksumOf(sql)`, `runMigrations(pool, directory, logger?)`; `databaseSettingsFrom(config, role)`, `openDatabase(config, logger, role)`; npm script `db:migrate`. No HTTP interface exists yet.

#### 14. Tests written and what they verify

- `src/shared/db/database.integration.test.ts` (8): checks out and releases a pooled connection and reports the scratch database; commits all statements of a transaction; rolls back a failed transaction and preserves the original error message; reports healthy with a measured round trip; reports unhealthy without throwing when the server is unreachable; applies a real migration once, then reports it as already applied without re-executing its `INSERT`; refuses an edited applied migration with `MIGRATION_CHECKSUM_MISMATCH`; rolls back a failing migration so its table does not exist and no history row is recorded. The suite creates a UUID-named scratch database and drops it with `FORCE` afterwards.
- `src/shared/db/migrations.test.ts` (8): timestamp ordering; non-SQL files ignored; invalid file names and duplicate versions rejected; unreadable directory reported; CRLF and LF checkouts checksum equally; SHA-256 shape; stability and sensitivity of the checksum.
- `src/bootstrap/database.test.ts` (5): configuration-to-pool mapping, role labels, environment overrides, pool construction and double close without a server, and rejection of `maxConnections: 0`.
- `src/bootstrap/config/app-config.test.ts` (+1): pool size and statement timeout defaults, overrides and range rejection.

When no PostgreSQL is reachable, the integration suite prints the host/database and the reason and skips — it never reports a fake pass.

#### 15. Actual results

- `docker compose up -d postgres` → container started, image `postgres:18-alpine` pulled, then pinned to `postgres:18.7-alpine`; health reported `healthy` after 2 s (first run) and 8 s after a restart and after the image re-create.
- `docker compose exec postgres postgres --version` → `postgres (PostgreSQL) 18.7`.
- Durability: a `persistence_probe` row written before `docker compose restart postgres` was still readable afterwards; `schema_migrations` also survived the image change and re-create.
- `npm test` → `Test Files 6 passed (6)`, `Tests 45 passed (45)`; the 8 database tests executed against PostgreSQL 18.7, not skipped.
- `npm run db:migrate` (twice, with environment variables supplied) → both exited 0 and logged `discovered: 0, applied: [], alreadyApplied: 0`; `\d schema_migrations` shows the expected columns, primary key and check constraint. A first run without environment variables exited 1 with `ConfigurationError` naming `DATABASE_URL`, `TERMINAL_TOKEN_SECRET`, `LEASE_HMAC_SECRET`, which is the intended fail-fast behaviour.
- `typecheck`, `lint`, `format:check` and `build` exit 0.

#### 16. Architectural decisions and reasons

- **Pin the patch image (`18.7-alpine`)** rather than the floating `18-alpine`: the reviewer and the author migrate against the same server, and `STACK.md` only requires staying within 18.x.
- **History table created by the runner, not by a migration:** a fresh database must be migratable without a bootstrap special case, and the runner is the only writer.
- **Checksum enforced on every run:** an edited applied migration is the classic cause of environments that silently diverge; failing loudly is cheaper than debugging it later.
- **One transaction per file:** keeps rollback scope small and lets earlier files stay applied, which is how every mainstream runner behaves.
- **Advisory lock rather than "run migrations in one deployment step only":** Compose, CI, and a developer can all run the command; the database, not the deployment process, guarantees the invariant.
- **Migration session disables `statement_timeout`:** DDL legitimately outruns the application timeout, and the previous value is restored so pooled sessions are unaffected.
- **Two new configuration knobs instead of constants:** pool size and statement timeout are exactly the values an operator needs to tune without a rebuild; the rest stay constants so the environment contract does not sprawl.
- **`pg` types come from `@types/pg`,** because `pg` ships no declarations; the driver stays raw SQL with no ORM (ADR-018).
- **Integration tests create their own database** rather than mutating the development database: tests must be repeatable and must never depend on or damage local data.

---

### C.10 T010 — Core POS event-storage schema

**Status:** IMPLEMENTED and verified.

#### 1. Feature name and purpose

The first real schema: everything ingestion must persist before any business effect exists — stores, terminals, batches, the immutable event log, per-event processing state, and durable return/void dependencies.

#### 2. Related Aptos requirement

`STACK.md` §5.1 (stores and terminals), §5.2 (batches, immutable events, processing state, dependencies), §5.8 (batch/worker support indexes), §4 (identifiers, money units, timestamps), ADR-005/ADR-007 (immutable events, separate processing state), ADR-008 (explicit dependency resolution), and `TODO.md` T010.

#### 3. Engineering problem being solved

Ingestion must never accept an event that belongs to no registered terminal, must never store the same event identity twice, and must be able to store a return whose sale has not arrived. Each of those is a database invariant, not an application convention: if the schema allows it, one buggy code path creates permanent corruption in an append-only log.

#### 4. Files created or modified

| File | Change |
|---|---|
| `migrations/20261204120000_create_core_event_storage.sql` | New. The six tables, their constraints and indexes. |
| `src/shared/db/schema.integration.test.ts` | New. 12 constraint and index tests against real PostgreSQL. |
| `src/shared/db/testing/scratch-database.ts` | New. Test-only harness: reachability probe, isolated database creation, repository migration run, drop with `FORCE`. |
| `src/shared/db/database.integration.test.ts` | Refactored onto the shared harness; the 8 pool/runner tests are unchanged in intent and assertions. |
| `tsconfig.build.json` | Excludes `src/**/testing/**` so test-only helpers never reach `dist/`. |
| `src/README.md` | Documents that `testing/` holds test-only helpers excluded from the build. |
| `migrations/README.md` | Lists the applied core-schema migration. |
| `TODO.md`, `IMPLEMENTATION_LOG.md` | T010 record, verification table, schema section. |

#### 5. Responsibility of each file

- The migration is the only definition of the core schema; it is immutable once applied.
- The schema test asserts database behaviour (error codes, index presence), not SQL text.
- The harness exists so each suite gets a disposable database; it is excluded from the production build because nothing at runtime may create or drop databases.

#### 6. Complete execution flow

1. `npm run db:migrate` loads pending files in timestamp order.
2. The runner opens one transaction, executes the whole file (node-postgres uses the simple query protocol when no parameters are supplied, so multi-statement DDL is allowed), records the version and checksum, and commits.
3. Any statement failure rolls back the entire file: no half-created schema and no history row.
4. The second run finds the version recorded with a matching checksum and reports it under `alreadyApplied`.

#### 7. Business rules and validation logic

- `pos_events.event_id` is the global event identity; `UNIQUE (terminal_id, terminal_sequence)` prevents one terminal from reusing a sequence number.
- `ingestion_batches.event_count > 0` and `pos_events.amount_minor >= 0` reject structurally invalid rows at the database boundary.
- Every state column is a `CHECK` list, so a typo cannot create a new status that no worker understands.
- `event_processing_state.event_id` is both primary key and foreign key: exactly one lifecycle row per accepted event, impossible without the event.
- `event_dependencies` has a foreign key on the dependent event only. The prerequisite may legitimately be missing; resolution status, not referential integrity, records that fact.
- Currency is `CHAR(3)` and nullable on an event (not every event type carries money); the type-specific payload validation is T013's job.

#### 8. Database operations

The migration creates `stores`, `terminals`, `ingestion_batches`, `pos_events`, `event_processing_state`, `event_dependencies`; three indexes on `pos_events`; one on `event_dependencies`; and two partial indexes (`idx_batches_ready`, `idx_event_state_pending`). No seed data and no runtime queries are added; the API that writes these tables arrives in T017.

#### 9. Transaction boundaries

The migration applies as one transaction (Section C.9). The schema itself defines the boundary the future ingestion transaction will use: batch row, event rows and initial processing-state rows in one commit, so a batch is durably accepted all-or-nothing.

#### 10. Concurrency handling

The schema prepares for concurrency without implementing it yet: the partial index on `status = 'ACCEPTED'` is what a future `FOR UPDATE SKIP LOCKED` claim will scan, and the unique constraints are what make two simultaneous duplicate uploads collapse to one durable record.

#### 11. Error handling and failure recovery

Constraint violations are surfaced as PostgreSQL SQLSTATEs (`23503` foreign key, `23505` unique, `23514` check). The API layer will map them to stable public errors in T017; the database tests assert the codes directly so a mapping cannot silently lose them.

#### 12. Important edge cases

| Edge case | Handling |
|---|---|
| Return arrives before its sale | `prerequisite_event_id` has no foreign key; the dependency row is storable as `UNRESOLVED` |
| Same event ID uploaded twice | Primary key rejection; the ingestion path will compare payload hashes before inserting |
| Terminal reuses a sequence for a different event | `UNIQUE (terminal_id, terminal_sequence)` rejection |
| Event references an unregistered terminal or store | Foreign-key rejection |
| Processing state for an unknown event | Foreign-key rejection |
| Invalid batch/event/processing status | `CHECK` rejection |
| Negative amount | `CHECK` rejection |
| Duplicate dependency pair | Composite primary key rejection |
| Migration re-run | Runner reports it as already applied; no DDL re-execution |

#### 13. APIs or interfaces involved

None at runtime yet. The tables are the interface that the T017 ingestion transaction and the T018 worker will use.

#### 14. Tests written and what they verify

`src/shared/db/schema.integration.test.ts` (12 tests): applies the real repository migration once and reports it as already applied on the next run; all six tables exist; a terminal for an unknown store, a batch for an unknown terminal, an event in an unknown batch, and processing state for an unknown event are all rejected with `23503`; duplicate event identity and reused terminal sequence are rejected with `23505`; a duplicate dependency pair is rejected with `23505`; an unresolved reference is still storable (proving the deliberate absent foreign key); unknown batch status, non-positive event count, unknown event type, negative amount and unknown processing status are rejected with `23514`; all six expected indexes exist and both worker indexes are partial.

#### 15. Actual results

- `npm run db:migrate` against the Compose database applied `20261204120000` in 58 ms; a second run logged `discovered: 1, applied: [], alreadyApplied: 1`, exit 0.
- `\dt` lists `event_dependencies`, `event_processing_state`, `ingestion_batches`, `pos_events`, `schema_migrations`, `stores`, `terminals`.
- Constraint inspection of `pos_events` shows the primary key, the three foreign keys, the terminal-sequence unique constraint, the event-type and amount checks, and the expected NOT NULL columns.
- `npm test` → `Test Files 7 passed (7)`, `Tests 57 passed (57)`; the 20 database tests executed, none skipped.
- `typecheck`, `lint`, `format:check`, `build` exit 0; `dist/` contains no `testing/` directory and no `*.test.js`.

#### 16. Architectural decisions and reasons

- **Schema in one migration for this task:** the six tables are one coherent capability and reference each other; splitting them would create migrations that cannot be applied independently anyway.
- **Constraints in the database, not only in Zod schemas:** the event log is append-only, so a bad row is permanent; `CHECK`/`UNIQUE`/`FOREIGN KEY` are the last line of defence that no future code path can bypass.
- **No `event_identities` table:** `STACK.md` §5.2 defers it until partitioned retention exists; adding it now would duplicate the primary key with no consumer.
- **No foreign key on `prerequisite_event_id`:** it would make the required orphan-return state impossible to store.
- **Partial indexes for the claim paths:** the worker scans a small pending set, not the whole history; the test asserts the `WHERE` clause so a future edit cannot silently make them full indexes.
- **Test harness in `testing/`, excluded from the build:** disposable databases must never be creatable by the running application.
- **Refactor of the existing integration test onto the harness:** the second suite needed the same 40 lines of database setup, and duplicating them would have produced two subtly different test environments.

---

### C.11 T011 — Financial, sales and projection schema

**Status:** IMPLEMENTED and verified.

#### 1. Feature name and purpose

The financial core: sale aggregates with cumulative return state, the immutable posting ledger every total is derived from, business-day and close records, and the projection generation/offset/snapshot tables that make rebuilds and snapshots safe.

#### 2. Related Aptos requirement

`STACK.md` §5.3 (sale and line aggregates), §5.4 (immutable postings, business days and totals), §5.5 (per-store sequences and snapshots), §4.2 (money as `BIGINT` minor units), ADR-009 (occurrence vs posting day), ADR-010 (close and adjustments), ADR-011 (posting ledger, not a general ledger), ADR-017 (facts vs projections), and `TODO.md` T011.

#### 3. Engineering problem being solved

The system must be able to prove a day's totals from append-only facts, never from mutable aggregates, and it must be able to rebuild those totals deterministically. That requires three things in the schema: postings that cannot be duplicated or silently edited, a committed per-store ordering (not `BIGSERIAL` allocation order), and totals keyed so that two generations can coexist while one is being rebuilt.

#### 4. Files created or modified

| File | Change |
|---|---|
| `migrations/20261204130000_create_financial_sales_projection_schema.sql` | New. Ten tables with constraints and indexes. |
| `src/shared/db/financial-schema.integration.test.ts` | New. 14 constraint, money-type and uniqueness tests against real PostgreSQL. |
| `migrations/README.md` | Lists the second applied migration. |
| `TODO.md`, `IMPLEMENTATION_LOG.md` | T011 record, verification table, schema section, and correction of the `attempts >= 0` claim (no such constraint exists). |

#### 5. Responsibility of each file

- `sale_aggregates` / `sale_line_aggregates` hold mutable, per-sale state (what has been returned, whether it is voided). They are not the source of reported totals.
- `financial_postings` is the immutable source of truth for money. Every totals row is a projection of this table.
- `business_days` and `business_day_close_records` record day state and prove a closed day.
- `projection_generations`, `active_projection_generation`, `store_day_totals`, `projection_partition_offsets` and `projection_snapshots` make the read model rebuildable without ever exposing a partial generation.

#### 6. Complete execution flow

At migration time there is no runtime flow: the runner applies the file in one transaction and records it. The schema encodes the future flow — a batch processing transaction inserts postings, updates aggregates, increments the store's `projection_partition_offsets` row, writes the totals delta and commits the batch status together.

#### 7. Business rules and validation logic

- Money and sequence columns are `BIGINT`; no `NUMERIC` or floating point exists anywhere in the financial tables.
- `UNIQUE (source_event_id, posting_line_key, posting_type)` means reprocessing the same event cannot create a second effect.
- `UNIQUE (store_id, partition_sequence)` gives every store one committed ordering; the offsets table is the counter that will allocate it under lock.
- `CHECK (posting_business_day >= original_business_day)` allows an on-time posting (equal) or a late adjustment (later), never a posting before the event's own day.
- `sale_aggregates.returned_amount_minor <= sale_amount_minor` and the line-level quantity/amount checks make over-return impossible even if application logic is wrong.
- `business_days` requires `starts_at < closes_at`, so an inverted business-day window cannot be stored.
- One close record per `(store_id, business_day)`, and only for a day that exists.
- `store_day_totals` is keyed by `(generation_id, store_id, business_day, currency_code)`: one row per currency, one set per generation, so a shadow rebuild cannot overwrite the active generation.
- `projection_snapshots` is unique per `(projection_name, partition_key, last_committed_sequence)`, so a snapshot cannot silently replace another at the same watermark.

#### 8. Database operations

The migration creates ten tables, one unique index (`uq_financial_postings_store_sequence`) and one reporting index (`idx_financial_postings_partition`). No rows are inserted. `sale_reference` is unique because a sale reference identifies one sale; `sale_event_id` is both the aggregate key and a foreign key to the immutable event.

#### 9. Transaction boundaries

The migration applies inside the runner's per-file transaction. The schema is designed for the T018/T019 processing boundary: postings, aggregate updates, offset increment, totals delta and batch status must commit together, and `partition_sequence` plus the offsets row are what make a committed watermark possible.

#### 10. Concurrency handling

`version` on `sale_aggregates` is an optimistic-concurrency token for aggregate updates; `UNIQUE (store_id, partition_sequence)` detects an ordering collision rather than allowing two postings to claim one position. Row locking (card, sale, business day) is application behaviour and arrives with those use cases.

#### 11. Error handling and failure recovery

Constraint violations surface as `23503` (missing event/store/business day), `23505` (duplicate posting identity, duplicate sequence, duplicate totals/snapshot) and `23514` (over-return, negative amount, inverted day, unknown status). Tests assert those codes directly so the API mapping cannot lose them.

#### 12. Important edge cases

| Edge case | Handling |
|---|---|
| Same event reprocessed | `UNIQUE (source_event_id, posting_line_key, posting_type)` rejects the second posting |
| Two postings claim one store position | `UNIQUE (store_id, partition_sequence)` rejects it |
| Late event posted to a later day | Allowed; `posting_business_day` later than `original_business_day`, with `LATE_ADJUSTMENT`/`ADJUSTMENTS` chosen by the application |
| Posting dated before the event's day | Rejected by `CHECK` |
| Return larger than the sale | Aggregate and line `CHECK`s reject it |
| Close record for a day that never existed | Foreign key rejects it |
| Two close records for one day | Unique constraint rejects the second |
| Shadow generation while the active one serves reads | Totals are keyed by generation, so both can exist |
| Amount above 2^53 | Stored exactly as `BIGINT`; verified by round-tripping `9007199254740993` |

#### 13. APIs or interfaces involved

None at runtime yet. These tables are the contract for T018 (batch processing), T019 (sale postings and projections), T021 (business-day close) and T027/T028 (rebuild and snapshots).

#### 14. Tests written and what they verify

`src/shared/db/financial-schema.integration.test.ts` (14 tests): both migrations apply once and report as already applied; all ten tables exist; a posting for an unknown event is rejected (`23503`); a posting without `original_business_day` is rejected (`23502`) and one dated before it (`23514`); duplicate event-line/type postings (`23505`); a reused per-store sequence is rejected while the same sequence in another store succeeds; money is `bigint` in `information_schema` and `9007199254740993` round-trips exactly; over-returned quantity and amount are rejected; negative sale amount and unknown sale status are rejected; an inverted business-day window is rejected; exactly one close record per store/day and no close record for an unknown day; totals unique per generation/store/day/currency; an active-generation pointer to an unknown generation is rejected; duplicate snapshot metadata at one sequence is rejected; an unknown generation status is rejected.

#### 15. Actual results

- `npm run db:migrate` applied `20261204130000` in 45 ms; a second run logged `applied: []`, `alreadyApplied: 2`, exit 0.
- `pg_tables` reports 17 tables in `public`; `schema_migrations` lists both versions.
- `npm test` → `Test Files 8 passed (8)`, `Tests 71 passed (71)`; the 34 database tests executed, none skipped.
- `typecheck`, `lint`, `format:check`, `build` exit 0.

Two failures occurred while writing the tests and were fixed, not worked around: an assertion expected `undefined` from `pool.query` (it resolves a `Result`), and the money-column count expected 13 but there are 11 `BIGINT` money/sequence columns. A third failure exposed a genuine test bug — the same posting line key was reused for the other store, tripping the identity unique constraint instead of the store-sequence rule under test.

#### 16. Architectural decisions and reasons

- **Two extra constraints beyond the printed `STACK.md` DDL:** the aggregate return cap and the business-day ordering check are invariants T011 explicitly asks the database to enforce; without them the same rule would exist only in code that later tasks might get wrong.
- **One posting table, not postings plus lines:** `STACK.md` §5.4 models a posting line as `posting_line_key` inside `financial_postings`; adding a second table would invent an unrequested structure.
- **`version` on `sale_aggregates`:** aggregate updates are read-modify-write today; an explicit token makes lost updates detectable even before row locking is added.
- **No trigger guarding posting immutability:** `STACK.md` does not specify one and the application only inserts; a trigger would be inventing policy. The invariant is enforced by the absence of update paths and recorded as technical debt in Section I.3.
- **Snapshot payload as `JSONB` plus a hash:** the hash proves integrity; the JSONB keeps the snapshot inspectable without a schema migration per projection shape.

---

### C.12 T012 — Gift-card and loyalty schema

**Status:** IMPLEMENTED and verified.

#### 1. Feature name and purpose

The last schema slice: gift cards with escrowed offline authority and an immutable card ledger, and the loyalty PN-counter's operation, component and balance tables. After this task every table named in `STACK.md` §5 exists.

#### 2. Related Aptos requirement

`STACK.md` §5.6 (cards, leases, redemptions, ledger), §5.7 (loyalty operations, components, balances), ADR-015 (global escrow bound and signed leases), ADR-016 (PN-counter convergence and debt policy), and `TODO.md` T012.

#### 3. Engineering problem being solved

Two idempotency problems that a schema can make impossible rather than merely discouraged: a retried redemption must not debit a card twice, and a replayed loyalty state must not add points twice. The first is solved by event identity on every debit, the second by one component row per customer/replica that a merge can only raise.

#### 4. Files created or modified

| File | Change |
|---|---|
| `migrations/20261204140000_create_giftcard_loyalty_schema.sql` | New. Seven tables and the active-lease index. |
| `src/shared/db/giftcard-loyalty-schema.integration.test.ts` | New. 10 constraint tests against real PostgreSQL. |
| `src/shared/db/financial-schema.integration.test.ts` | Migration-list assertions made robust to later migrations (`arrayContaining` instead of an exact list). |
| `migrations/README.md` | Lists the third applied migration. |
| `TODO.md`, `IMPLEMENTATION_LOG.md` | T012 record, verification table, schema/invariant sections, and stale task-ID fixes in Section E.2 and Section I.3. |

#### 5. Responsibility of each file

- `gift_cards` holds the authoritative balance and the per-card overdraft limit.
- `gift_card_leases` holds the outstanding authority; its unclosed rows are the `R` in `R <= max(B,0) + L`.
- `gift_card_redemptions` and `gift_card_ledger_entries` are the immutable record of what was actually spent.
- `loyalty_operations` records each replica's fact; `loyalty_counter_components` is the merge target; `loyalty_balances` is the derived read row.

#### 6. Complete execution flow

No runtime flow yet. The schema defines the future lease-allocation transaction (lock the card row, sum unclosed authorizations, insert a lease with a fresh fencing epoch), the online redemption transaction (lock or conditionally update the card, insert the redemption and ledger entry, decrement the balance), and the reconciliation transaction (fence the lease, insert missing debits once, close the lease).

#### 7. Business rules and validation logic

- `authorized_minor > 0` and `issued_at < expires_at` make a nonsensical lease unstorable.
- `max_offline_overdraft_minor >= 0` prevents a negative risk limit from shrinking the escrow bound.
- `amount_minor > 0` on redemptions; `points > 0` on loyalty operations — a zero operation is a no-op that should not consume an identity.
- `balance_minor` and `balance_points` are signed: overdraft and loyalty debt must be representable (ADR-015, ADR-016).
- Status columns are closed lists (`ACTIVE/BLOCKED/CLOSED/OVERDRAWN`, `ACTIVE/RECONCILING/CLOSED/FENCED/QUARANTINED`, `PENDING_LEASE_CLOSE/APPLIED/REJECTED/QUARANTINED`, `ONLINE/OFFLINE`).
- `UNIQUE (source_event_id, entry_type)` allows a debit and a later reversal for one event but never two debits.
- A component row is unique per `(customer_id, replica_id)`, so a merge has exactly one target.

#### 8. Database operations

The migration creates seven tables and `idx_gift_card_leases_active` on `(card_id, status)`, which is the index a lease-allocation or reconciliation transaction uses to find unclosed authority. It inserts no rows.

#### 9. Transaction boundaries

The migration applies in the runner's per-file transaction. Future boundaries the schema supports: lease allocation (card row lock + lease insert), online redemption (card lock + redemption + ledger + balance), reconciliation (card and lease locks + debits + lease close), each committing atomically.

#### 10. Concurrency handling

The uniqueness rules are the cross-replica coordination: a duplicate redemption event or ledger entry fails regardless of which API instance handles the retry. `gift_cards.version` and `gift_card_leases.fencing_epoch` are the tokens later transactions will use; the card row lock itself is application behaviour (T023/T024).

#### 11. Error handling and failure recovery

Violations surface as `23503` (unknown card, lease, event, store or terminal), `23505` (duplicate redemption event, duplicate ledger effect, duplicate component or balance) and `23514` (non-positive amount or points, inverted lease window, negative overdraft limit, unknown status). Tests assert the codes directly.

#### 12. Important edge cases

| Edge case | Handling |
|---|---|
| Retried redemption upload | `redemption_event_id` primary key rejects the second insert |
| Debit plus reversal for one event | Allowed by `(source_event_id, entry_type)` |
| Offline overspend | Negative `balance_minor` is storable; the application flags it |
| Lease issued after it expires | Rejected by `issued_at < expires_at` |
| Lease without a store/terminal | Rejected by foreign keys |
| Online redemption with no lease | `lease_id` is nullable |
| Replayed loyalty state | `cumulative_component_after` merges by maximum; component row is unique per replica |
| Two replicas for one customer | Two component rows; the balance is their merge |
| Loyalty debt | Negative `balance_points` with `has_debt` |

#### 13. APIs or interfaces involved

None at runtime yet. These tables are the contract for T023 (online redemption), T024 (lease allocation), T025 (offline spend and reconciliation) and T026 (loyalty convergence).

#### 14. Tests written and what they verify

`src/shared/db/giftcard-loyalty-schema.integration.test.ts` (10 tests): the migration applies once and all seven tables exist; zero and negative lease authorizations and an inverted lease window are rejected (`23514`); an unknown lease status and a lease for an unregistered card are rejected (`23514`, `23503`); a negative card balance with `OVERDRAWN` is accepted while a negative overdraft limit and unknown status are rejected; non-positive redemption amounts, unknown mode and unknown status are rejected; a duplicate redemption event is rejected (`23505`) and a redemption referencing a missing lease is rejected (`23503`); a duplicate ledger effect is rejected while a different entry type is accepted; non-positive points, unknown operation type and duplicate operation identity are rejected; one component per customer/replica is enforced while another replica is accepted; a negative loyalty balance with `has_debt` is stored and a duplicate balance row is rejected.

#### 15. Actual results

- `npm run db:migrate` applied `20261204140000` in 38 ms; a second run logged `applied: []`, `alreadyApplied: 3`, exit 0.
- `pg_tables` reports 24 tables; `schema_migrations` lists all three versions.
- `npm test` → `Test Files 9 passed (9)`, `Tests 81 passed (81)`; the 44 database tests executed, none skipped.
- `typecheck`, `lint`, `format:check`, `build` exit 0.

Adding this migration broke an assertion in the T011 suite that expected exactly two applied versions; the assertion was corrected to check membership rather than an exact list, because a later migration must not fail an earlier suite. That is a test-expectation fix, not a behaviour change.

#### 16. Architectural decisions and reasons

- **Signed balances, non-negative limits:** the exposure model requires negative balances to be visible; making the balance unsigned would force a separate debt column that no requirement asks for.
- **No `CHECK (balance >= 0)` on either balance table:** a constraint that can only be satisfied by hiding an overspend is worse than no constraint.
- **Event identity on redemptions and ledger entries:** idempotency is enforced where retries land, not in a separate dedup table.
- **`lease_id` nullable on redemptions:** online redemptions legitimately have no offline lease.
- **Cumulative component column:** merging by maximum requires the replica's running total, not just the delta; storing only `points` would make replay non-idempotent.
- **No automatic balance maintenance:** deriving `loyalty_balances` and card balances from their ledgers is application logic with locking; a trigger would hide the transaction boundary the later tasks must prove.

---

## D. Database implementation

### C.13 T013 — Shared domain primitives and contracts

**Status:** IMPLEMENTED and verified.

#### 1. Feature name and purpose

The cross-cutting value types and contracts every later feature builds on: exact money, canonical hashing, versioned POS event schemas, the store-local business-day calendar, and typed errors with one transport mapping.

#### 2. Related Aptos requirement

`STACK.md` §4 (money, timestamps, JSON and hashing), §6.1 (event envelope), §8 (error model), `PROJECT.md` §7.1–§7.4, ADR-009 (business day), ADR-012 (money), ADR-017 (canonical hash), and `TODO.md` T013.

#### 3. Engineering problem being solved

Each primitive has a failure mode that is silent in ordinary code: float money loses cents, unordered JSON hashes the same payload differently after each serializer, a fixed UTC offset misdates a business day across DST, and an unexpected exception leaks SQL to a caller. Each is implemented and tested once instead of being re-invented per feature.

#### 4. Files created

| File | Purpose |
|---|---|
| `src/shared/money/money.ts` | Private-constructor `Money`; bigint minor units, validated ISO currency, add/subtract/compare/negate/abs, JSON as a decimal string |
| `src/shared/money/money.test.ts` | 9 tests |
| `src/shared/hashing/canonical-json.ts` | Canonical JSON (sorted keys, no whitespace), `hashCanonical`, `sha256Hex` |
| `src/shared/hashing/canonical-json.test.ts` | 9 tests |
| `src/shared/events/pos-event.ts` | Envelope plus six payload schemas, cross-field refinements, `parsePosEvent`, `hashPosEvent` |
| `src/shared/events/pos-event.test.ts` | 15 tests |
| `src/shared/time/business-day.ts` | `businessDayOf`, `businessDayWindow` (Luxon, IANA zone, 02:00 cutoff) |
| `src/shared/time/business-day.test.ts` | 10 tests |
| `src/shared/errors/app-error.ts` | `APP_ERROR_CODES`, `AppError`, `isAppError` |
| `src/shared/errors/app-error.test.ts` | 4 tests |
| `src/api/error-response.ts` | Error code → HTTP status, fixed public messages |
| `src/api/error-response.test.ts` | 7 tests |

#### 5. Contracts

**Money.** `amountMinor` is `bigint`; the constructor is private and the instance frozen. `Money.parse` accepts only `/^-?(0|[1-9]\d*)$/` and rejects `-0`; currency must match `/^[A-Z]{3}$/`. Cross-currency arithmetic throws `BUSINESS_RULE_VIOLATION`. `toJSON()` is `{ amountMinor: string, currencyCode: string }`. Amounts stay in minor units, so no currency-exponent table exists yet (Section I.3).

**Canonical JSON.** Object keys sort by UTF-16 code unit, no whitespace is emitted, array order is preserved, `-0` normalises to `0`, and non-finite numbers, bigint, `undefined`, functions and circular structures throw `VALIDATION_ERROR`. `sha256Hex` hashes UTF-8 with Node `crypto`.

**Events.** `schemaVersion` is the literal 1. The envelope is `eventId`, `terminalSequence` (positive decimal string), `schemaVersion`, `occurredAt` (ISO instant with an explicit offset), `referenceEventId`, `customerId`, `giftCardId`, plus the type-specific `currencyCode`, `amountMinor` and `payload`. Amounts and quantities are decimal strings only. A `sale`/`return` header must equal the sum of its line amounts, line identities must be unique, `return`/`void` must set `referenceEventId`, an offline `giftcard_redeem` must carry `leaseId`, and loyalty events carry `replicaId`, positive `points` and `cumulativeComponentAfter` with null money fields. `parsePosEvent` throws `VALIDATION_ERROR` whose details are only `{ path, message }`; `hashPosEvent` hashes the validated event canonically.

**Business day.** `businessDayOf(instant, zone, cutoff = '02:00')` keeps the local date when the local seconds of day are `>=` the cutoff and uses the previous date otherwise. `businessDayWindow(day, zone)` rebuilds both boundaries from local dates, so an unrealisable 02:00 in a spring-forward gap yields a 23-hour window (Section D.9).

**Errors.** `APP_ERROR_CODES` is exactly the 16 `STACK.md` §8 codes. `DEPENDENCY_PENDING` maps to 409 because it is a processing state a caller may be waiting on. `INTERNAL_ERROR` and `DATABASE_UNAVAILABLE` always return fixed messages, and any unexpected error maps to `INTERNAL_ERROR` without its message, SQL or stack.

**Retry identity.** `recordEvent` also compares the stored terminal and store: the same event ID from a different terminal or store is `EVENT_ID_PAYLOAD_CONFLICT` even when the payload matches, because the identity belongs to the terminal that created it.

#### 6. Actual results

- `npm test` → `Test Files 15 passed (15)`, `Tests 135 passed (135)`: 91 unit and 44 real-PostgreSQL integration tests.
- `npx vitest run src/shared/events src/shared/time src/shared/money src/shared/hashing src/shared/errors src/api` → 54 passed in 6 files.
- `typecheck`, `lint`, `format:check` and `build` exit 0; `@types/luxon` is a devDependency and `luxon` a runtime dependency, both exact.

| Failure | Cause | Resolution |
|---|---|---|
| Event refinement threw `SyntaxError: Cannot convert 12.50 to a BigInt` | Zod runs the object refinement even when a field already failed, so `BigInt(amountMinor)` saw the raw invalid value | Conversion returns `null` unless the value is a decimal integer string; the refinement compares only convertible values |
| Business-day test expected `2026-03-08` but received `2026-03-09` | The window end was `start.plus({ days: 1 })`; in a spring-forward gap the start had already moved to 03:00, so the end landed on the next day's 03:00 | Each boundary is rebuilt from its local date at the cutoff, giving the correct 23-hour window; the boundary test passes |
| Lint: unsafe assignment of a Vitest asymmetric matcher, and an unnecessary assertion | `expect.stringContaining` returns `any`; a cast duplicated the declared return type | Asserted the issue path directly and removed the cast |

The first two failures were production defects exposed by the new tests, not test-only adjustments.

---

### C.14 T014 — Simulator terminal-local database and event creation

**Status:** IMPLEMENTED and verified.

#### 1. Feature name and purpose

The durable SQLite store inside the simulated terminal: it keeps a locally committed sale/return/void and an outbox row for later upload, survives a restart, and never reuses an event identity or sequence.

#### 2. Related Aptos requirement

`STACK.md` §1.2 (SQLite via `better-sqlite3`, atomic local transaction plus outbox), §2.2 (close SQLite cleanly), §4.1 (terminal creates the event ID once), ADR-004 (durable local outbox), ADR-006 (retry with the same identity), and `TODO.md` T014.

#### 3. Engineering problem being solved

Two failures are easy to miss without a real local database: a write that stores the event but crashes before the outbox row (or the reverse), and a retry that consumes a second sequence or overwrites a local transaction. Both are prevented structurally — one immediate SQLite transaction, sequence allocation inside it, and identity comparison on retry — instead of by ordering statements carefully.

#### 4. Files created

| File | Purpose |
|---|---|
| `src/modules/simulator/README.md` | Module boundary and durability rules |
| `src/modules/simulator/infrastructure/local-migrations.ts` | Four ordered migrations, versions 1–4 |
| `src/modules/simulator/infrastructure/local-database.ts` | WAL/FK/FULL-sync database, migration guard, immediate transaction helper |
| `src/modules/simulator/infrastructure/local-event-store.ts` | `LocalEventDraft`, `recordEvent` |
| `src/modules/simulator/infrastructure/local-event-store.test.ts` | 10 acceptance tests |

#### 5. Contracts

`LocalEventDraft` is the full event envelope minus `terminalSequence` (a distributive `Omit`, so the six-type union survives), plus `terminalId` and `storeId`. `recordEvent` returns the validated `PosEvent`, its canonical hash, `outboxStatus: 'PENDING'` and the committed `createdAt`.

Write path: in one `IMMEDIATE` transaction, look up the event ID; on a hit rebuild the event with the stored sequence, re-hash it and return the original record when the hash matches, otherwise throw `EVENT_ID_PAYLOAD_CONFLICT` and roll back. On a miss, allocate the sequence with `INSERT ... ON CONFLICT(terminal_id) DO UPDATE SET last_sequence = last_sequence + 1 RETURNING last_sequence`, validate the complete event with `parsePosEvent`, hash and canonicalise it, then insert `local_transactions` and the `PENDING` `event_outbox` row. Validation runs **after** allocation but still inside the transaction, so a rejected payload rolls both the sequence and any rows back.

Migration guard: versions must be exactly 1..n in order; `PRAGMA user_version` records progress; a database whose version is newer than the code is refused and the connection is closed so the file is not left locked. `tsc` does not copy `.sql` data files into `dist/`, so the SQLite migrations are TypeScript strings that travel with the build.

#### 6. Actual results

- `npx vitest run src/modules/simulator` → 9 passed in 1 file.
- `npm test` → `Test Files 18 passed (18)`, `Tests 157 passed (157)`: 113 unit and 44 real-PostgreSQL integration tests.
- `typecheck`, `lint`, `format:check`, `build` exit 0; `better-sqlite3` 13.2.0 and `@types/better-sqlite3` 9.6.0 are exact; `npm install-scripts ls` reports no unreviewed install scripts because the package ships its prebuilt binary.

| Test | Proves |
|---|---|
| commit stores both | one local transaction and one `PENDING` outbox row, sequence `1` |
| rejected payload | no rows and no consumed sequence; the next valid event gets `1` |
| restart | reopened file continues at `2`; the first event's identity and hash are unchanged |
| retry | same event ID, sequence and hash; still one row |
| different content | `EVENT_ID_PAYLOAD_CONFLICT`; stored hash and JSON unchanged |
| two terminals | each starts at `1`; the same terminal increments |
| fresh database | version 4 and exactly the four tables; reopening is a no-op |
| newer database | refused with `VALIDATION_ERROR`; the file can then be deleted, proving the handle was released |
| lease state | zero authorization and an already-expired lease are rejected, including across different ISO offsets |

| Failure | Cause | Resolution |
|---|---|---|
| Constructor left the SQLite file locked when the migration guard threw | The opened handle was never closed on the failure path; on Windows the test's cleanup then failed with `EBUSY` | The constructor closes the connection and rethrows, so a refused database does not leak a handle |
| The "forced failure" test did not throw | The helper passed the same amount to the header and the line, so the payload was valid | The helper takes separate header and line amounts |
| An offset-comparison bug in the lease check | The first draft compared the timestamps as text, which accepts an expired lease when the two offsets differ | The check uses `julianday()`, which parses the ISO offset; a test covers `+05:30` |

All three were defects in the new code or its tests, not in the database.

---

### C.15 T015 — Offline operation and reliable batch upload

**Status:** IMPLEMENTED and verified.

#### 1. Feature name and purpose

The upload half of the simulated terminal: work offline without losing events, then send bounded batches in which every retry carries the same batch identity and payload, and acknowledge an event only after the central API durably accepted it.

#### 2. Related Aptos requirement

`STACK.md` §1.2 (upload under at-least-once with stable event IDs) and §6.1 (batch limits), `PROJECT.md` §7.2 (idempotent effects) and §7.6 (batch semantics), ADR-004 (durable local outbox) and ADR-006 (exactly-once effects with retries), and `TODO.md` T015.

#### 3. Engineering problem being solved

A naive uploader loses data in three ways: it deletes the outbox row when the request is sent, re-groups pending events into a different batch on retry, or hammers a recovering API with immediate retries. The uploader instead keeps every row until durable acceptance, persists the batch ID before the first send, and schedules a bounded jittered retry that a tight caller loop cannot bypass.

#### 4. Files created

| File | Purpose |
|---|---|
| `src/modules/simulator/domain/retry-policy.ts` | `retryDelayMs` with injected random source |
| `src/modules/simulator/domain/retry-policy.test.ts` | 5 unit tests |
| `src/modules/simulator/application/batch-transport.ts` | `BatchSubmission`, `BatchAcceptance`, `BatchTransport` port |
| `src/modules/simulator/application/outbox-port.ts` | `OutboxPort` so the use case does not import SQLite |
| `src/modules/simulator/application/batch-uploader.ts` | `BatchUploader`, `UploadOutcome` |
| `src/modules/simulator/application/batch-uploader.test.ts` | 7 acceptance tests with a fake transport |
| `src/modules/simulator/infrastructure/local-outbox-repository.ts` | Batch selection, trim, acknowledgement and failure statements |

#### 5. Contracts

`BatchUploader` constructor: `(outbox: OutboxPort, transport: BatchTransport, now: () => Date, options)`. Defaults: 200 events, 262,144 bytes, 1 s base delay, 300 s ceiling, 0.2 jitter. `uploadNextBatch()` returns `OFFLINE`, `IDLE`, `ACKNOWLEDGED` or `SCHEDULED`; at most one batch is attempted per call.

Selection runs in one immediate transaction: the earliest sendable `PENDING` row (next attempt due or unset) determines the batch. If it already has a `batch_id`, exactly that batch is reused; otherwise a new UUID is assigned to at most `maxEvents` earliest rows of that terminal and store. The uploader then trims by canonical payload bytes *before sending* and returns excluded rows to the unbatched pool, so a retried batch never changes membership. The payload is `{batchId, terminalId, storeId, events}` and `payloadSha256` is its canonical hash; events are re-validated from stored canonical JSON.

On `send` rejection, `attempt_count` is incremented, `last_error_code` recorded and `next_attempt_at` set from `retryDelayMs(maxAttempt + 1)`; rows stay `PENDING`, so a conflict is surfaced, never dropped. A succeeded send marks the batch `ACKNOWLEDGED` with the API's `acknowledgedAt`; nothing is acknowledged before that resolve.

#### 6. Actual results

- `npx vitest run src/modules/simulator` → 22 passed in 3 files (5 retry, 7 upload, 10 store).
- `npm test` → `Test Files 18 passed (18)`, `Tests 157 passed (157)`: 113 unit and 44 real-PostgreSQL integration tests.
- `typecheck`, `lint`, `format:check`, `build` exit 0.

| Failure | Cause | Resolution |
|---|---|---|
| Every upload test failed with `SqliteError: ambiguous column name: event_id` | Both joined tables have `event_id`, and the select list did not qualify it | Columns are selected through the `o` and `t` aliases |
| Typecheck: `Cannot find name 'OutboxBatchCandidate'` and lint "redundant type" | The repository imported `OutboxEvent` and `OutboxPort` but not the batch type | Added the import from the application port |

---

### C.16 T016 — Fastify API and terminal authentication

**Status:** IMPLEMENTED and verified.

#### 1. Feature name and purpose

The first runnable HTTP process: a Fastify instance with the shared logger, health endpoints, server-assigned request IDs and stable error responses, plus the bearer authentication that every private route will use to identify an active terminal and its store.

#### 2. Related Aptos requirement

`STACK.md` §1.1 (Fastify 5, Pino, Zod, no secrets in logs), §2.1 (liveness and readiness), §5.1 (token hashes, terminal/store authorization), §6.1 (bearer credential; derive the store from the registration), §8 (stable error codes), ADR-004/ADR-006, and `TODO.md` T016.

#### 3. Engineering problem being solved

A health endpoint that only says "process is up" is useless when the database is down, and an API that trusts a store ID from the request body lets one terminal write into another store. Readiness therefore performs a real query, and authentication resolves the store from `terminals` and never from caller input.

#### 4. Files created

| File | Purpose |
|---|---|
| `src/api/app.ts` | `buildApp`, request IDs, health routes, error handler |
| `src/api/app.test.ts` | 5 tests: liveness, readiness, failure, request ID, token not logged |
| `src/api/terminal-auth.ts` | `requireTerminal` preHandler, `authenticatedTerminal`, request typing |
| `src/api/terminal-auth.test.ts` | 5 preHandler tests |
| `src/api/terminal-authenticator.ts` | `PostgresTerminalAuthenticator` over `token_hash` |
| `src/api/terminal-authenticator.integration.test.ts` | 7 tests against real PostgreSQL |
| `src/bootstrap/api.ts` | Composition root, listen, SIGTERM/SIGINT shutdown |
| `src/main.ts` | Process entry point; only the `api` role exists |
| `Dockerfile`, `.dockerignore` | API image and build-context exclusions |

#### 5. Contracts

`GET /health/live` returns `{status:'ok'}` without touching a dependency. `GET /health/ready` runs `SELECT 1`; success is `{status:'ready', database:{latencyMs}}`, failure is 503 with the fixed `DATABASE_UNAVAILABLE` body. Every response carries a server-generated `x-request-id`; an inbound `x-request-id` is ignored (`requestIdHeader: false`). Unexpected errors map through `toErrorResponse` and their message, SQL and stack are logged, never returned.

Authentication: `Authorization: Bearer <token>`; the token is hashed with SHA-256 and matched against `terminals.token_hash`. Missing or malformed header, unknown token, revoked terminal and an inactive store are rejected before any handler runs; a `:storeId` route parameter must equal the terminal's registered store. Unknown and revoked both return 401 so the API cannot be used to enumerate terminals.

#### 6. Actual results

- Local start: `node dist/main.js api` on port 3101 answered `/health/live` 200 `{"status":"ok"}` and `/health/ready` 200 `{"status":"ready","database":{"latencyMs":20}}`; every response carried a UUID `x-request-id`.
- Unreachable database: the same process pointed at port 5999 answered liveness 200 and readiness 503 with the fixed body.
- Compose: `docker compose build api` succeeded and `docker compose up -d api` reported healthy; `http://127.0.0.1:3001/health/live` and `/health/ready` both returned 200 with `env: production` logs. The container was then stopped; PostgreSQL was left running.
- `npm test` → `Test Files 21 passed (21)`, `Tests 174 passed (174)`; `typecheck`, `lint`, `format:check` and `build` exit 0.

| Failure | Cause | Resolution |
|---|---|---|
| Every app test timed out at 5 s and a standalone probe hung too | A two-argument `onRequest` hook that returns `undefined` makes Fastify 5 wait forever; the probe isolated it to that hook shape | The hook uses the callback form with `done()` |
| Docker build failed in `npm ci` with `node-gyp rebuild` (no Python) | The Alpine image had no usable prebuilt better-sqlite3, and the API image does not need a compiler at all | Base image is `node:24-slim` and both installs use `--ignore-scripts`; better-sqlite3 ships N-API prebuilds |
| `buildApp` return type rejected because the instance was generic over Pino's `Logger` | Fastify's default logger type is `FastifyBaseLogger` | `ApiApp` names the concrete instance type with `FastifyBaseLogger` and the cast became unnecessary |
| Lint: `require-await` and `no-misused-promises` | Async handlers with no `await`, and a promise-returning hook in a void position | `/health/live` is sync; the hook uses the callback form; `requireTerminal` is typed `preHandlerAsyncHookHandler` |

---

### C.17 T017 — Idempotent batch-ingestion API

**Status:** IMPLEMENTED and verified.

#### 1. Feature name and purpose

Durable acceptance of a terminal's batch: validate everything before touching the database, commit the batch identity, immutable events and initial processing states atomically, and answer retries and integrity conflicts with stable codes. Read-only status and inspection endpoints expose committed state.

#### 2. Related Aptos requirement

`STACK.md` §5.2 (batch and event schema, identity rules), §6.1–§6.3 (request, validation, acceptance transaction, responses), §8 (error codes), §9.3 invariants 1–2, ADR-004/ADR-006, and `TODO.md` T017.

#### 3. Engineering problem being solved

A terminal may resend a batch after a lost response, and a central API may receive the same identity on two replicas at once. Acceptance must therefore be idempotent at the database, not in process memory: a retry returns the committed state, a changed payload under a used ID is a conflict, and no partial batch survives a failed event.

#### 4. Files created

| File | Purpose |
|---|---|
| `src/modules/ingestion/domain/batch-request.ts` | Envelope and event validation, duplicate identity checks, canonical payload |
| `src/modules/ingestion/application/ingestion-repository.ts` | `IngestionRepository` port and read models |
| `src/modules/ingestion/infrastructure/postgres-ingestion-repository.ts` | Transactional acceptance, batch status, event inspection |
| `src/api/ingestion-routes.ts` | The three HTTP routes and store scoping |
| `src/modules/ingestion/README.md` | Module boundary and rules |
| 3 test files | 9 domain, 12 HTTP, 8 real-PostgreSQL tests |

#### 5. Contracts

`POST /api/v1/pos/events/batch` → `202` for a new durable batch, `200` for an identical retry, `409` `BATCH_ID_CONFLICT` or `EVENT_ID_PAYLOAD_CONFLICT`, `400` `VALIDATION_ERROR`, `401` without a credential. The store is never read from the request: the canonical payload is `{batchId, terminalId, storeId, events}` with the store from `terminals`. `payloadSha256` is computed on the server with the same canonical-JSON function the simulator uses; the simulator's formula reproduces the stored hash exactly.

Every event is inserted with `ON CONFLICT (event_id) DO NOTHING`; when the row exists, its stored hash, terminal and store are compared with the request. A different hash rolls back the entire transaction. Terminal-sequence reuse by another event is `BUSINESS_RULE_VIOLATION` before the unique constraint can surface as a 500. Batch status is scoped to the authenticated terminal's store, so another store's batch or event is `404`, not `403`, and cannot be probed.

`GET /api/v1/pos/batches/:batchId` reports stored/applied/pending/rejected/quarantined counts from `event_processing_state`; `GET /api/v1/pos/events/:eventId` returns the immutable envelope, processing state, dependency links in both directions and financial postings.

#### 6. Actual results

- End-to-end against a throw-away database: new batch `202` with `acceptedCount: 1`; identical retry `200` with `duplicateCount: 1`; changed payload under the same batch ID `409 BATCH_ID_CONFLICT`; changed payload under the same event ID `409 EVENT_ID_PAYLOAD_CONFLICT`; duplicate event in a new batch accepted with `acceptedCount: 0, duplicateCount: 1`; malformed amount `400` with `events.0.amountMinor`; no credential `401`. Afterwards the database held exactly two batches and one event; the conflicted batch and the malformed batch committed nothing.
- The stored batch hash `4781f3fa…8e5e71` equals the hash the simulator's canonical formula produces for the same payload.
- `npm test` → `Test Files 24 passed (24)`, `Tests 203 passed (203)`; `typecheck`, `lint`, `format:check` and `build` exit 0.

| Failure | Cause | Resolution |
|---|---|---|
| `TS2307` for every shared import in the new integration suite | The file sits one directory deeper than the existing suites, so `../../shared` was one level short | Imports use `../../../shared` |
| Lint: unsafe `any` from `Reflect.get`, `Promise.reject(unknown)`, `expect.stringMatching` | The rules are type-aware and treat those values as `any` | Annotated the reflected value as `unknown`, typed the fake failure as `Error`, asserted the hash separately |

---

### C.18 T018 — Database-backed batch worker

**Status:** IMPLEMENTED and verified. The business processor is T019; no worker process role is selectable yet.

#### 1. Feature name and purpose

The lifecycle that turns an accepted batch into a finished one: claim safely under concurrency, run one bounded unit of work in a transaction, persist the outcome with the batch status, retry a failed batch, and shut down without abandoning an in-flight batch.

#### 2. Related Aptos requirement

`STACK.md` §2.1 (worker role, safe claiming), §5.2 (batch and processing states), §9.3 invariants 1, 3 and 14, ADR-013 (database-backed workers, short transactions, bounded batches), and `TODO.md` T018.

#### 3. Engineering problem being solved

Two workers polling the same table must not process one batch twice, a crash mid-batch must not leave half its effects, and a retry must not require a broker. Row locks with `SKIP LOCKED`, one transaction per batch and a separate failure record solve all three in PostgreSQL.

#### 4. Files created

| File | Purpose |
|---|---|
| `src/workers/batch/batch-processor.ts` | Processor port, claimed batch/event types, `PermanentProcessingFailure` |
| `src/workers/batch/batch-worker.ts` | Claim query, transaction scope, status derivation, failure recording, poll loops, `stop()` |
| `src/workers/batch/batch-worker.integration.test.ts` | 9 real-PostgreSQL tests |
| `src/bootstrap/worker.ts` | Composition root: config, pool, run loop, SIGTERM/SIGINT shutdown |

#### 5. Contracts

Claim: `SELECT … WHERE status IN ('ACCEPTED','FAILED_RETRYABLE') ORDER BY received_at FOR UPDATE SKIP LOCKED LIMIT 1` followed by an `UPDATE` to `PROCESSING` that increments `attempt_count`. The lock exists only inside the processing transaction, so no idle claim can block another worker.

Every event state update and the final batch status commit with the processor's writes. The final status is `COMPLETED_WITH_PENDING` when any event remains `RECEIVED`, `PENDING_DEPENDENCY`, `PENDING_LEASE_RECONCILIATION` or `PROCESSING`, otherwise `COMPLETED`.

On a processor failure the whole transaction rolls back, including the claim. A second transaction records the failed attempt as `FAILED_RETRYABLE`, or `FAILED_FINAL` when the attempt bound is reached or the processor threw `PermanentProcessingFailure`. Because a rollback restores the previous status, the failure record accepts both `ACCEPTED` and `FAILED_RETRYABLE`.

`stop()` sets a flag, lets the in-flight transaction finish, and resolves after every poll loop exits. Run loops never die on a database error: the claim rolled back, so the batch stays claimable and the loop retries after the poll interval.

#### 6. Actual results

- `npx vitest run src/workers` → `Test Files 1 passed (1)`, `Tests 9 passed (9)`; `npm test` → 212 passed in 25 files.

| Failure | Cause | Resolution |
|---|---|---|
| A retry at the attempt bound returned `IDLE` instead of `FAILED_FINAL` | The failure record only matched `ACCEPTED`, but the rollback restores `FAILED_RETRYABLE`, so the second failure recorded nothing | The failure `UPDATE` matches both claimable states |
| Lint: unused `ClaimedBatch` import | The processor callback takes the port's own type | Import removed |

---

### C.19 T019 — Sale processing, immutable postings and store-day totals

**Status:** IMPLEMENTED and verified. Returns and voids are T020; late adjustments are T021.

#### 1. Feature name and purpose

Turn accepted sale events into durable business state: a sale aggregate with line identities, one immutable signed financial posting, and the store-day totals projection, all in the worker's transaction.

#### 2. Related Aptos requirement

`STACK.md` §5.3 (sale aggregates and lines), §5.4 (financial posting rules and projection bucket semantics), §5.5 (committed per-store sequence), §9.3 invariants 5–6 and 14, ADR-011, and `TODO.md` T019.

#### 3. Engineering problem being solved

Totals must be reproducible from immutable facts, not from mutable aggregate rows. A sale therefore writes its posting and the projection offset/watermark in the same transaction as the aggregate, and a reprocessed batch must not add a second posting or a second increment.

#### 4. Files created

| File | Purpose |
|---|---|
| `src/modules/sales/domain/sale-payload.ts` | Re-validates the stored payload and proves lines equal the header amount |
| `src/modules/sales/infrastructure/sale-batch-processor.ts` | Sale aggregate, posting, sequence and projection writes |
| `src/harness/verification/totals-oracle.ts` | Independent expected-totals calculation for the harness |
| `migrations/20261204150000_create_posting_immutability_guard.sql` | Trigger rejecting `UPDATE`/`DELETE` on `financial_postings` |
| 3 test files | 4 payload, 3 oracle and 8 real-PostgreSQL tests |

#### 5. Contracts

For each `sale` event the processor loads the store's zone and cutoff, computes the business day from `occurredAt`, inserts the aggregate (`ON CONFLICT DO NOTHING`) and its lines, then checks for an existing posting under `(source_event_id, posting_line_key, posting_type)`. Only a missing posting gets a new `financial_postings` row, the next committed per-store `partition_sequence` and a `store_day_totals` upsert; a replay therefore adds nothing. A reused `saleReference` under a different event is a permanent `BUSINESS_RULE_VIOLATION`, so the batch ends `FAILED_FINAL` rather than retrying forever.

The active `STORE_DAY_TOTALS` generation is created on first sale under a transaction-scoped advisory lock, so two workers cannot create two active generations. Postings are appended with `SALE`/`SALES` and the positive amount; returns, voids and late adjustments use their own categories in later tasks. The projection keeps `sales_minor` and `net_sales_minor` in step; T019 posts to the original day because closed-day handling is T021.

#### 6. Actual results

- End-to-end on a throw-away database: the API accepted a sale batch, the real `node dist/main.js worker` role claimed it, and the batch became `COMPLETED` with one applied event. SQL showed one aggregate, one line, one posting (`SALE,SALES,1250,seq=1,day=2026-12-04`), `store_day_totals` at `sales=1250, net=1250`, and one `ACTIVE` generation.
- `npm test` → `Test Files 28 passed (28)`, `Tests 227 passed (227)`; `typecheck`, `lint`, `format:check` and `build` exit 0.

| Failure | Cause | Resolution |
|---|---|---|
| Every processing test returned `RETRY_SCHEDULED` | `business_day_cutoff::text` renders `02:00:00`, which the `HH:MM` parser rejects | The query formats the cutoff as `HH:MM` |
| `bind message supplies 9 parameters … requires 10` | The posting `INSERT` listed `posting_type` as a parameter but passed the amount positionally | The SQL uses the literal `'SALE'` and `'SALES'` with nine parameters |

---

### C.20 T020 — Return/void dependencies and financial effects

**Status:** IMPLEMENTED and verified. Business-day close and late adjustments are T021.

#### 1. Feature name and purpose

Correct a posted sale without touching its original posting: a return credits back what was returned, a void reverses what remains, and either may arrive before the sale it corrects.

#### 2. Related Aptos requirement

`STACK.md` §5.3 (return/void rules, over-return caps, void policy), §5.4 (compensating postings and projection buckets), §9.3 invariants 5–6, ADR-011, and `TODO.md` T020.

#### 3. Engineering problem being solved

Offline terminals upload in sequence order per terminal, but a return can reach the server before the sale it references. Dropping it, failing the batch or blocking the worker would lose money; applying it without the sale would break the cumulative caps. The correction is therefore persisted as a dependency, and the sale's transaction settles all dependants it unblocks.

#### 4. Files created

| File | Purpose |
|---|---|
| `src/modules/sales/domain/return-void-payload.ts` | Re-validates stored return lines and the sale reference |
| `src/modules/sales/infrastructure/sales-ledger.ts` | Shared posting sequence and projection writers |
| `src/modules/sales/infrastructure/sales-batch-processor.ts` | Sale, return and void settlement plus dependency resolution |
| `migrations/20261204160000_create_operational_exception_view.sql` | `v_operational_exceptions` view |
| 2 test files | 6 payload unit tests and 9 real-PostgreSQL tests |

#### 5. Contracts

For a return, the processor locks the sale aggregate, re-reads its lines under `FOR UPDATE`, and rejects the event with `OVER_RETURN` if any line's returned quantity or amount, or the aggregate's returned amount, would exceed the sale. An accepted return appends `RETURN`/`RETURNS` with a negative signed amount and adds the magnitude to `returns_minor`, then moves the aggregate to `PARTIALLY_RETURNED` or `FULLY_RETURNED`. A void appends `VOID_REVERSAL`/`VOIDS` for the unreturned remainder, sets `is_voided` and `VOIDED`; a second void is `REJECTED`/`ALREADY_VOIDED`, and a void after any return is `QUARANTINED`/`SALE_PARTIALLY_RETURNED` because no residual-reversal policy is agreed.

A correction whose sale has no aggregate is stored in `event_dependencies` (`RETURN_REQUIRES_SALE` or `VOID_REQUIRES_SALE`) with state `PENDING_DEPENDENCY` and reason `SALE_NOT_POSTED`; its batch completes as `COMPLETED_WITH_PENDING`. When the sale posts, unresolved dependants are selected with `FOR UPDATE`, ordered by `(occurred_at, event_id)`, settled in the same transaction, their dependency becomes `RESOLVED` or `REJECTED`, and the parked batch flips to `COMPLETED` once no event is pending. Postings stay on the sale's original business day until T021 introduces late adjustments.

`v_operational_exceptions` returns two kinds of row: `UNRESOLVED_DEPENDENCY` with the prerequisite event, dependency type and `age_seconds` from the event's occurrence, and `QUARANTINED_EVENT` with its reason code. Nothing is silently discarded.

#### 6. Actual results

- `npx vitest run src/modules/sales src/harness` → 25 passed in 4 files; `npm test` → 243 passed in 30 files.
- A parked return and a parked void both resolved when a different worker instance processed the later sale batch; the parked batch changed from `COMPLETED_WITH_PENDING` to `COMPLETED`, the dependency to `RESOLVED`, and the view stopped listing it.
- Void-before-sale produced `SALE 1250` and `VOID_REVERSAL -1250`, totals `sales=1250, voids=1250, net=0`.

| Failure | Cause | Resolution |
|---|---|---|
| `operator is not unique: - unknown` (`42725`) | The projection SQL wrote `-$5` directly | The negative net value is passed as a typed parameter |
| Tests rejected re-used terminal sequences | Each test reused sequence `1` across batches | A per-test counter allocates unique sequences |

---

### C.21 T021 — Business-day posting, closing and close/post concurrency

**Status:** IMPLEMENTED and verified. The daily-totals and adjustment read APIs are T022.

#### 1. Feature name and purpose

Seal each store's business day at its local 02:00 boundary and keep it sealed. An effect that arrives after the close is booked in the first later open day as an adjustment that still names the day it happened, so a published report is never rewritten.

#### 2. Related Aptos requirement

`PROJECT.md` R4 and §7.4; `STACK.md` §5.4 (close records, `LATE_ADJUSTMENT`/`ADJUSTMENTS`), §7.4 (close workflow), §9.3 invariants 6–8; ADR-010; `TODO.md` T021.

#### 3. Engineering problem being solved

Closing and posting race. If a close reads totals while a posting is still writing, an event can be missed by the report and still be booked into the day it belongs to — silently changing a number finance has already seen. Both operations therefore serialise on the same rows, and the posting decision is a function of the day status read under that lock.

#### 4. Files

| File | Purpose |
|---|---|
| `src/modules/business-days/domain/business-day-status.ts` | `OPEN -> CLOSING -> CLOSED` guard, bucket folding, canonical close snapshot and hash |
| `src/modules/business-days/infrastructure/business-day-ledger.ts` | Store ledger lock, lazy day creation, posting-day walk, closed-day snapshot, due-day query |
| `src/modules/business-days/application/business-day-closer.ts` | Close use-case port and result types |
| `src/modules/business-days/infrastructure/postgres-business-day-closer.ts` | Drain then seal; one bounded transaction for the seal; `closeInTransaction` for a caller-owned transaction |
| `src/workers/batch/backlog-drainer.ts` | Adapts `BatchWorker` into the close's drain port (store + cutoff filter, wait-claim) |
| `src/workers/batch/batch-worker.ts` | `processNextBatch(options)` gained an optional store/cutoff filter and `lockMode: 'skip' \| 'wait'` |
| `src/modules/business-days/infrastructure/business-day-close-worker.ts` | Bounded poll loop; one transaction per day; failures logged and retried |
| `src/bootstrap/day-close.ts`, `src/main.ts`, `src/bootstrap/database.ts` | The `day-close` process role and its pool label |
| `src/modules/stores/infrastructure/store-clock.ts` | The one store zone/cutoff read port, now shared by sales and business-days |
| `src/shared/time/business-day.ts` | Added `shiftBusinessDay` (pure UTC date arithmetic); the 02:00 half-open calendar is unchanged |
| `src/modules/sales/infrastructure/sales-ledger.ts` | Exposes the store-ledger lock; the sequence is now an increment on the locked row |
| `src/modules/sales/infrastructure/sales-batch-processor.ts` | Resolves the posting day per effect; emits late adjustments; idempotency lookup ignores posting type |
| `migrations/20261204170000_create_business_day_close_guards.sql` | Append-only close records, sealed `CLOSED` days, `CLOSED` requires `closed_at`/`close_hash` |
| 3 test files | 10 unit, 12 close integration, 3 concurrency integration |

#### 5. Contracts

**Posting day.** `resolvePostingDay` creates the store-day row if it is missing (`ON CONFLICT DO NOTHING`) and reads its status `FOR UPDATE`. `OPEN` receives the effect. Anything else walks forward one day at a time until a non-closed day is found; that day gets the posting with `posting_type = LATE_ADJUSTMENT`, `category = ADJUSTMENTS`, the original day preserved, and a signed amount (`+` for a late sale, `−` for a late return or void). The walk is bounded at 3,660 days. Corrections also set `reference_posting_id` to the sale's own posting.

**Backlog drain (ADR-022).** Before sealing, `close` loops over the store's claimable backlog: `BatchWorker.processNextBatch({ storeId, receivedBefore: closesAt, lockMode: 'wait' })` claims the oldest `ACCEPTED`/`FAILED_RETRYABLE` batch with `FOR UPDATE` (no `SKIP LOCKED`), so a batch another worker already claimed is waited for rather than skipped, and processes it in its own transaction. The loop stops when nothing is claimable, and is bounded at 1,000 batches per close; a longer backlog leaves the day `OPEN` for the next poll. Failures follow normal worker policy (retry, then `FAILED_FINAL`), so a poison batch cannot block the close forever.

**Close.** One transaction: store ledger lock → day row lock → (if already `CLOSED`) return the stored record and write nothing → count accepted batches for the store received before `closes_at` and refuse with `BacklogNotDrainedError` if any remain → `OPEN -> CLOSING` → aggregate totals from `financial_postings` for that posting day → count unresolved dependencies in the day's window → insert the close record with canonical JSON and SHA-256 and `accepted_batch_watermark` = close start → `CLOSING -> CLOSED` with `closed_at`, `close_hash` and `unresolved_dependency_count` → commit. A refusal drains again and retries, up to three attempts, then fails as a retryable business-rule error. The refusal check takes no batch lock, so the seal cannot form a cycle with a drain or a worker. `CLOSING` is transaction-scoped and never committed, so a crash leaves `OPEN` with no record and the retry is safe; a durably `CLOSING` day would need a recovery protocol and nothing requires one.

**Lock order.** (1) `projection_partition_offsets` for `(STORE_DAY_TOTALS, store)` — the per-store ledger lock, always first, already the row every posting updates; (2) `business_days` rows; (3) `sale_aggregates`, then `sale_line_aggregates`. Because every posting and every close takes (1) first, transactions for one store are totally ordered and a cycle is impossible. The batch claim adds a lock on `ingestion_batches` *before* (1) in both the worker and the drain, in the same order, so that path cannot close a cycle either; the sealing transaction only reads `ingestion_batches`.

**Unresolved dependencies at close.** They do not block the close. They are counted in `business_days.unresolved_dependency_count` and listed by event id in the close snapshot, so nothing is silently dropped. A dependency whose batch was drained still has its correction parked and is counted here. When the sale later arrives the existing resolver settles the correction through the posting-day policy, so it becomes an adjustment in the then-open day; the closed record is untouched.

**Immutability.** `financial_postings` was already append-only. Migration `20261204170000` extends the same rule to `business_day_close_records` and rejects any `UPDATE`/`DELETE` of a `CLOSED` `business_days` row, plus a constraint that a `CLOSED` day carries `closed_at` and `close_hash`.

**Idempotency.** A posting is looked up by `(source_event_id, posting_line_key)` without the posting type, so a replay never re-decides the on-time/late case and never adds a second row. A repeated close returns the stored record (same `close_id`, hash and `closed_at`) and writes nothing. A failed close leaves no partial state.

#### 6. Actual results

- `npx vitest run src/modules/business-days` → 25 passed in 3 files.
- `npm test` → 268 passed in 33 files.
- `typecheck`, `lint`, `format:check`, `build` → exit 0.
- `npm run db:migrate` applied `20261204170000` to the local Compose database (14 ms); six migrations now applied.
- The real `day-close` role (`node dist/main.js day-close`) closed a seeded due day in a throw-away database: log line `{"msg":"business day closed","storeId":"STORE-E2E","businessDay":"2026-11-30","totalsSha256":"d6aeae0a…"}`, `business_days.status = CLOSED` with a 64-character `close_hash`, and one close record with `totals: []`. The database was dropped afterwards.
- The write lock was proven with a barrier in both directions: a posting holding the locks makes the close wait 300 ms and then include the sale; a batch another worker has claimed makes the close wait 300 ms and then include it. An event accepted after the cutoff still books as a `LATE_ADJUSTMENT` on the next day.
- A batch accepted but never processed was sealed into its own day by the close: `SALE` posting on `2026-12-04`, `sales = 1250`, batch `COMPLETED`, no `2026-12-05` totals row. Sealing that same backlog directly through `closeInTransaction` was refused with `BacklogNotDrainedError` and left no day row, record, posting or totals behind.

| Failure | Cause | Resolution |
|---|---|---|
| `no-unsafe-assignment` / `no-unsafe-return` in the new test file | `pool.query` without a row type returns `any` | Every helper declares its row interface and passes it as the generic |
| A race assertion read `posting?.day ?? '' > businessDay` | `??` binds looser than `>`, so the comparison was part of the fallback | Parenthesised the comparison |

---

### C.22 T022 — Daily totals and adjustment query APIs

**Status:** IMPLEMENTED and verified. Gift-card redemption is T023.

#### 1. Feature name and purpose

Answer finance's two questions from one consistent snapshot: what did a store/day/currency trade, and where did every later adjustment come from?

#### 2. Related Aptos requirement

`PROJECT.md` §7.4; `STACK.md` §6.4–§6.5 (endpoint contracts), §7.3 (a report never sees half a batch), §5.4 (bucket semantics); `TODO.md` T022.

#### 3. Engineering problem being solved

A report reads several tables (day status, active generation, watermark, totals, adjustments). Under `READ COMMITTED` a batch committing between two of those statements could produce a total that never existed as a whole. Reporting therefore runs every read in one `REPEATABLE READ READ ONLY` transaction, and totals are a point lookup on the active projection generation rather than a scan of postings.

#### 4. Files

| File | Purpose |
|---|---|
| `src/modules/reporting/domain/reporting-query.ts` | Parses and validates day/currency/reason/limit/cursor; maps reason to event type |
| `src/modules/reporting/domain/reporting-query.test.ts` | 5 unit tests for calendar dates, filters and bounds |
| `src/modules/reporting/application/reporting-repository.ts` | Read port and view types |
| `src/modules/reporting/infrastructure/postgres-reporting-repository.ts` | Snapshot reads of totals and adjustments |
| `src/modules/reporting/infrastructure/reporting.integration.test.ts` | 8 real-PostgreSQL tests |
| `src/api/reporting-routes.ts` | The two authenticated, store-scoped read routes |
| `src/api/reporting-routes.test.ts` | 4 HTTP contract tests |
| `src/shared/db/database.ts` | `withReadSnapshot` (`REPEATABLE READ READ ONLY`) |
| `src/shared/errors/app-error.ts`, `src/api/error-response.ts` | `STORE_NOT_FOUND`, `BUSINESS_DAY_NOT_FOUND` (404) |
| `migrations/20261204180000_create_reporting_read_indexes.sql` | Partial adjustment index |

#### 5. Contracts

**`GET /api/v1/stores/:storeId/daily-totals?businessDay=YYYY-MM-DD[&currencyCode=USD]`.** Returns `storeId`, `businessDay`, `status`, `closedAt`, `projectionGeneration`, `watermark.partitionSequence` and `currencies[]`: one totals object per currency (`salesMinor`, `returnsMinor`, `voidsMinor`, `adjustmentsMinor`, `netSalesMinor`, all decimal strings), ordered by currency. Codes are never added together. A day with no posting in the requested (or the store's) currency returns a zeroed bucket rather than an empty report.

**`GET /api/v1/stores/:storeId/adjustments?businessDay=...&currencyCode=...&reason=LATE_EVENT|LATE_RETURN|LATE_VOID&limit=1..200&cursor=N`.** The day is the posting day. Returns `adjustments[]` in committed `partition_sequence` order, each with posting id, source event id/type, reason, original and posting business day, currency, signed amount, `referencePostingId`, sequence and links to the source event and the original day's report, plus `nextCursor` for keyset paging. Limit defaults to 50 and is capped at 200; one extra row is fetched to decide whether another page exists.

**Snapshot.** Every method opens `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY`; the server rejects a write on this path. A posting and its totals delta commit in the same worker transaction, so a report either sees both or neither.

**Errors.** Unknown store → 404 `STORE_NOT_FOUND`; a store with no row for that day → 404 `BUSINESS_DAY_NOT_FOUND`; malformed day, lowercase/short currency, unknown reason, non-integer or out-of-range limit, or non-numeric cursor → 400 `VALIDATION_ERROR` with `details.field`. A valid terminal asking for another store is refused with 403 `TERMINAL_NOT_AUTHORIZED_FOR_STORE` before any read, and the query store is always taken from the authenticated terminal, not the path.

**Index.** `idx_financial_postings_adjustments (store_id, posting_business_day, partition_sequence) WHERE category = 'ADJUSTMENTS'` matches the filter and the sort. `store_day_totals` and `business_days` are already served by their primary keys.

#### 6. Actual results

- `npx vitest run src/modules/reporting src/api` → 53 passed in 8 files (17 new reporting tests among them: 5 unit, 4 HTTP contract, 8 integration).
- `npm test` → 285 passed in 36 files (109 real-PostgreSQL integration tests).
- `typecheck`, `lint`, `format:check`, `build` → exit 0.
- The integration suite proves: sealed totals 1250 with status `CLOSED`, generation and watermark `3`; an open day reporting `adjustments = -50`, `net = -50`; a zero `EUR` bucket; `BUSINESS_DAY_NOT_FOUND` / `STORE_NOT_FOUND`; both adjustments traceable in sequence order with the late return referencing the sale posting; `limit=1` paging with `nextCursor = 2` then `3`; reason and currency filters; the planner choosing `idx_financial_postings_adjustments` under `enable_seqscan = off`; and an uncommitted posting plus its totals delta invisible before commit and visible after it.

| Failure | Cause | Resolution |
|---|---|---|
| `no-unsafe-assignment` in the integration test | `expect.any(String)` is typed `any` | Replaced with fixed posting-id constants |
| Prettier rejected 5 new files | Long signatures and call sites | `prettier --write` on the new module |

---

### C.23 T023 — Exact online gift-card redemption

**Status:** IMPLEMENTED and verified. Offline lease allocation is T024.

#### 1. Feature name and purpose

Spend a gift card online exactly once per redemption event, against funds that offline leases have not already reserved, even when two requests race.

#### 2. Related Aptos requirement

`STACK.md` §5.6, §6.7 and §7.5; ADR-015 (escrow invariant), ADR-017 (immutable ledger); `TODO.md` T023.

#### 3. Engineering problem being solved

A balance check followed by a separate debit lets two requests both pass the check. The check and the debit must happen while the card row is locked, and a lost response must not debit twice on retry. Both are answered by doing everything in one transaction keyed by the source event.

#### 4. Files

| File | Purpose |
|---|---|
| `src/modules/gift-cards/domain/gift-card-redemption.ts` | Pure spend rule: `max(0, B − R)`, currency/status/amount checks |
| `src/modules/gift-cards/domain/gift-card-redemption.test.ts` | 5 unit tests |
| `src/modules/gift-cards/application/gift-card-redemption-repository.ts` | Command/receipt port |
| `src/modules/gift-cards/infrastructure/postgres-gift-card-redemption-repository.ts` | The atomic redemption transaction |
| `src/modules/gift-cards/infrastructure/gift-card-redemption.integration.test.ts` | 8 real-PostgreSQL tests |
| `src/shared/errors/app-error.ts`, `src/api/error-response.ts` | `GIFT_CARD_NOT_FOUND` (404) |

#### 5. Contracts

**Order of work in one transaction.** `SELECT … FROM gift_cards WHERE card_id = $1 FOR UPDATE` (per-card serialisation, no process lock) → load and compare the `pos_events` row (`giftcard_redeem`, same store, card, currency and amount) → look up `gift_card_redemptions` by `redemption_event_id` and, if present, require identical content and return a `duplicate: true` receipt without writing → sum `authorized_minor` of `ACTIVE`/`RECONCILING` leases → assert the spend → `UPDATE gift_cards SET balance_minor, version + 1` → insert the `APPLIED` `ONLINE` redemption → insert one `ONLINE_REDEMPTION` ledger entry with `delta_minor = −amount`.

**Spend rule.** `spendable = max(0, balance − Σ active lease authorizations)`; the debit is permitted only when `0 < amount <= spendable`. Currencies must match exactly; only an `ACTIVE` card may spend.

**Idempotency.** The redemption is keyed by `redemption_event_id` (primary key) and the ledger by `(source_event_id, entry_type)`, so a replay cannot write a second effect. A retry with a different card, store, terminal, currency or amount returns `EVENT_ID_PAYLOAD_CONFLICT`, as does a command that disagrees with the stored event.

**Errors.** `VALIDATION_ERROR` for a non-positive amount; `BUSINESS_RULE_VIOLATION` for a currency mismatch or a non-active card; `INSUFFICIENT_BALANCE` (with `spendableMinor`) when the amount exceeds the unencumbered balance; `GIFT_CARD_NOT_FOUND` for an unknown card; `EVENT_NOT_FOUND` when the source event is missing.

#### 6. Actual results

- `npx vitest run src/modules/gift-cards` → 15 passed in 2 files (10 real PostgreSQL).
- `npm test` → 298 passed in 38 files (117 real-PostgreSQL integration tests).
- `typecheck`, `lint`, `format:check`, `build` → exit 0.
- Two `2000` redemptions on a `3000` card, run concurrently through separate pool connections, produced exactly one success and one `INSUFFICIENT_BALANCE`, a closing balance of `1000`, one redemption row and one `−2000` ledger entry. An identical retry returned `duplicate: true` with the balance unchanged; a changed amount under the same event conflicted; a command naming another terminal than the stored event conflicted; a non-positive amount was a validation error; a `2500` active lease left `500` spendable, refusing `2000` and allowing `500`.

| Failure | Cause | Resolution |
|---|---|---|
| `sequenceCounter is not defined` in the helper | Declared inside the `describe` callback, used by a module-level helper | Moved to module scope |
| A pre-transaction amount check threw instead of rejecting | `redeem` was a non-async method returning a promise | Made `redeem` `async` so validation surfaces as a rejection |

---

### C.24 T024 — Globally bounded offline escrow and signed leases

**Status:** IMPLEMENTED and verified. Terminal-local spending and reconciliation are T025.

#### 1. Feature name and purpose

Hand a terminal a bounded, signed right to spend offline, while guaranteeing that the sum of all such rights across every store never exceeds the card's positive balance plus its configured overdraft budget.

#### 2. Related Aptos requirement

`PROJECT.md` §7; `STACK.md` §5.6, §6.6 and §7.5; ADR-015 (locked policy); `TODO.md` T024.

#### 3. Engineering problem being solved

Independent per-store limits multiply the worst-case exposure. The allocator must serialise per card and check one global inequality, then sign a claim that binds every fact a terminal will later rely on. Concurrent allocation has to be correct across API replicas, so the control is a card row lock.

#### 4. Files

| File | Purpose |
|---|---|
| `src/modules/gift-cards/domain/lease-allocation.ts` | `R + requested <= max(B, 0) + L`, per-lease/per-terminal caps, TTL |
| `src/modules/gift-cards/domain/lease-claim.ts` | Canonical claim, HMAC-SHA256 signing and verification |
| `src/modules/gift-cards/application/gift-card-lease-repository.ts` | Allocation and verification port |
| `src/modules/gift-cards/infrastructure/postgres-gift-card-lease-repository.ts` | Transactional allocator and claim verifier |
| `src/modules/gift-cards/infrastructure/gift-card-lease.integration.test.ts` | 8 real-PostgreSQL tests |
| `src/modules/gift-cards/domain/lease-allocation.test.ts`, `lease-claim.test.ts` | 10 unit tests |

#### 5. Contracts

**Allocation transaction.** Lock `gift_cards` `FOR UPDATE` → require an `ACTIVE` terminal in the requested store → lock that terminal row `FOR UPDATE` (so `MAX(fencing_epoch)+1` is monotonic per terminal) → sum `ACTIVE`/`RECONCILING` rights for the card (`R`) and for the terminal → assert the invariant and caps → insert an `ACTIVE` lease with `issued_at`, `expires_at = issued_at + 1h` and `token_hash = SHA-256(token)` → return the signed token. Card-then-terminal is the only lock order used here; online redemption takes only the card lock.

**Claim.** `{version: 1, leaseId, cardId, storeId, terminalId, currencyCode, authorizedMinor, issuedAt, expiresAt, fencingEpoch}` signed as `base64url(canonicalJson(claim)) + '.' + base64url(HMAC-SHA256(payloadSegment))`. Verification checks the signature before parsing, validates the shape and timestamps, and rejects an expired token against the supplied clock.

**Database verification.** `verifyClaim` loads the lease and requires `ACTIVE`/`RECONCILING`; `FENCED`, `CLOSED` or `QUARANTINED` is 409 `LEASE_ALREADY_CLOSED`. Card, store, terminal, currency, cap or fencing epoch differing from the stored row is 422 `LEASE_CLAIM_INVALID`, as is any signature, shape or expiry failure.

**Policy.** `L` is `gift_cards.max_offline_overdraft_minor`. As ADR-015 records for its worked example, the same amount is the per-lease and per-terminal cap; total rights remain bounded by `max(B,0) + L`. Requests above a cap or the global budget return 409 `INSUFFICIENT_OFFLINE_AUTHORITY` (the per-lease cap is a 400 `VALIDATION_ERROR`).

#### 6. Actual results

- `npx vitest run src/modules/gift-cards` → 33 passed in 5 files (18 real PostgreSQL).
- `npm test` → 318 passed in 41 files (127 real-PostgreSQL integration tests).
- `typecheck`, `lint`, `format:check`, `build` → exit 0.
- The worked example: `B = 3000`, `L = 2500`, two `2500` leases issued (`R = 5000 <= 5500`), the third refused; five concurrent `2500` requests produced exactly two leases and `R = 5000`. A 2500 lease left 500 online spendable, so a 1000 redemption failed with `INSUFFICIENT_BALANCE` and 500 succeeded. Modified, expired, fenced and stale-epoch tokens all failed verification; the stored row held the SHA-256 token hash, never the token.

---

### C.25 T025 — Terminal-local offline spending and lease reconciliation

**Status:** IMPLEMENTED and verified. The loyalty PN-counter is T026.

#### 1. Feature name and purpose

Let a disconnected terminal spend a signed lease safely, then reconcile it centrally so each offline redemption is debited exactly once and unused authority is released.

#### 2. Related Aptos requirement

`PROJECT.md` §7; `STACK.md` §5.6, §6.8, §7.5; ADR-015; `TODO.md` T025.

#### 3. Engineering problem being solved

A terminal cannot ask the database whether a redemption fits: it is offline. The local file must therefore hold the lease and its spend counter, and the local transaction must cover both the event and the counter. On reconnect, the centre must not trust the terminal's arithmetic: it re-validates the signed claim and every ingested event, then applies each debit once.

#### 4. Files

| File | Purpose |
|---|---|
| `src/modules/simulator/infrastructure/local-lease-store.ts` | Durable local lease facts, spend counter, closed/fenced state |
| `src/modules/simulator/application/offline-lease-spender.ts` | The atomic local spend |
| `src/modules/simulator/application/offline-lease-spender.test.ts` | 6 SQLite tests |
| `src/modules/simulator/infrastructure/local-event-store.ts` | Added `hasEvent` for redemption idempotency |
| `src/modules/gift-cards/application/lease-reconciliation-repository.ts` | Reconciliation command/result port |
| `src/modules/gift-cards/infrastructure/postgres-lease-reconciliation-repository.ts` | The central reconciliation transaction |
| `src/modules/gift-cards/infrastructure/lease-reconciliation.integration.test.ts` | 6 real-PostgreSQL tests incl. the 40-card scenario |

#### 5. Contracts

**Local spend.** One SQLite immediate transaction: lease exists, is `ACTIVE`, unexpired on the terminal clock, and belongs to this terminal/card/currency → the redemption event ID is absent from `local_transactions` → `spent + amount <= authorized` → write the `giftcard_redeem` event with `payload.mode = OFFLINE` and `payload.leaseId`, its `PENDING` outbox row, and `spent_minor`. A replay returns `duplicate: true` with the stored values; a replay with different content conflicts and rolls back. Reopening the file preserves spend.

**Central reconcile.** Verify the HMAC token and that it names this lease/store/terminal → lock the card row, then the lease row → match the claim to the stored lease → for each redemption, require an ingested `giftcard_redeem` event whose payload names this lease and whose card, currency, terminal, store and amount match → sum existing plus new spend and require `<= authorized` → apply each new debit once (`APPLIED` `OFFLINE` redemption, one `OFFLINE_REDEMPTION` ledger entry, event state `APPLIED`) → close the lease with `final_spend_minor` (so only unused authority is released) → flag a negative card balance `OVERDRAWN`. A closed lease replay verifies the recorded outcome and returns `ALREADY_CLOSED`; a different redemption set on a closed lease is refused. An un-ingested event fails with `EVENT_NOT_FOUND` and releases nothing, so an uncertain lease stays encumbered.

#### 6. Actual results

- `npx vitest run src/modules/simulator src/modules/gift-cards` → 67 passed in 10 files.
- `npm test` → 330 passed in 43 files (133 real-PostgreSQL integration tests).
- `typecheck`, `lint`, `format:check`, `build` → exit 0.
- 40 cards, 3 stores: each card took two 2500 leases from two stores and reconciled both, spending 5000 against a bound of 5500; every card ended at `-2000` and `OVERDRAWN`, and every lease closed with `releasedAuthorityMinor = 0`.

| Failure | Cause | Resolution |
|---|---|---|
| Two lint errors | An unused loop index and an unused first-spend value | Removed the index and asserted the first result inline |

---

### C.26 T026 — Loyalty PN-counter end to end

**Status:** IMPLEMENTED and verified.

#### 1. Feature name and purpose

Accumulate loyalty points so that reordered or replayed terminal uploads converge to the same balance, and debt is carried rather than lost.

#### 2. Related Aptos requirement

`PROJECT.md` §7; `STACK.md` §7.6; ADR-016; `TODO.md` T026.

#### 3. Engineering problem being solved

A terminal cannot coordinate counters with the centre. Adding signed deltas would double count a replayed batch and diverge under reordering. A PN-counter keeps one component per terminal replica and merges component-wise maximum, so the result is independent of order and repetition.

#### 4. Files

| File | Purpose |
|---|---|
| `src/modules/loyalty/domain/pn-counter.ts` | Components, maximum merge, balance and spendability |
| `src/modules/loyalty/domain/pn-counter.test.ts` | 5 unit tests for convergence and debt |
| `src/modules/loyalty/application/loyalty-repository.ts` | Merge/read port |
| `src/modules/loyalty/infrastructure/postgres-loyalty-repository.ts` | Central idempotent merge and balance upsert |
| `src/modules/loyalty/infrastructure/loyalty.integration.test.ts` | 5 real-PostgreSQL tests |
| `src/modules/simulator/infrastructure/local-loyalty-store.ts` | Terminal SQLite component/operation writer |
| `src/modules/simulator/infrastructure/local-loyalty-store.test.ts` | 4 SQLite tests |
| `src/modules/simulator/infrastructure/local-migrations.ts` | Migration 5 for the two local tables |

#### 5. Contracts

**Merge.** Each operation carries its event ID, customer, replica, type, points and the replica's cumulative component after the operation. Merging sets that replica's earned (or burned) component to `max(existing, incoming)`; totals are recomputed from components, never incremented. The operation event ID makes replay a no-op.

**Balance.** `earnedTotal − burnedTotal`. Negative is debt (`hasDebt`), not a rejection; `spendable` is the positive part only, so a later earning must offset debt first.

**Local.** One SQLite transaction records the operation and the advanced component. A replayed ID returns the current balance with `applied: false`; a restart preserves both.

#### 6. Actual results

- `npx vitest run src/modules/simulator src/modules/loyalty` → 42 passed in 7 files.
- `npm test` → 344 passed in 46 files (138 real-PostgreSQL integration tests).
- `typecheck`, `lint`, `format:check`, `build` → exit 0.
- 500 − 300 − 300 converges to `-100` in forward and reverse order; a later 150 earning gives `50` spendable; a replayed operation leaves `500` unchanged.

| Failure | Cause | Resolution |
|---|---|---|
| Private method not found | Used `this.getBalanceInternal` for a `#`-private method | Called `this.#getBalanceInternal` |
| Migration assertions | Migration 5 adds two tables and raises the version | Updated the expected version (4 → 5) and table list |
| Lint: unnecessary assertions | Tuple indexing is already non-optional | Removed the `!` assertions |

---

### D.1 Current state

PostgreSQL 18.7 runs from `compose.yaml`, and the single runner in `src/shared/db/migrations.ts` owns schema history. Twenty-four tables exist: the runner's `schema_migrations` plus every table named in `STACK.md` §5 — core event storage (T010), financial/sales/projection (T011), and gift-card/loyalty (T012). There is no seed data. Concrete repositories now issue the application SQL: ingestion (`postgres-ingestion-repository.ts`), sales and business-day posting (`sales-ledger.ts`, `business-day-ledger.ts`), terminal authentication and the `SELECT 1` health probe.

### D.2 Runner-owned table: `schema_migrations`

```sql
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,          -- the 14-digit file prefix
  name TEXT NOT NULL,                -- the file description, e.g. create_core_event_storage
  checksum CHAR(64) NOT NULL,        -- SHA-256 of the LF-normalised file
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  execution_ms INTEGER NOT NULL CHECK (execution_ms >= 0),
  applied_by TEXT NOT NULL DEFAULT current_user
);
```

Created by the runner rather than by a migration so any empty database can be migrated. The checksum column is what makes an applied migration immutable (Section C.9).

### D.3 Core event-storage tables (T010, migration `20261204120000`)

| Table | Purpose | Constraints that matter |
|---|---|---|
| `stores` | Store identity, timezone, 02:00 cutoff, currency, status | PK `store_id`; `status IN ('ACTIVE','INACTIVE')` |
| `terminals` | Terminal identity, owning store, token hash, status | PK `terminal_id`; FK `store_id`; `UNIQUE (terminal_id, store_id)`; `status IN ('ACTIVE','REVOKED')` |
| `ingestion_batches` | Batch envelope identity, payload hash, lifecycle, retry count | PK `batch_id`; FKs to terminal and store; `UNIQUE (terminal_id, batch_id)`; `event_count > 0`; seven-state `CHECK` |
| `pos_events` | Immutable accepted POS event log and global event identity | PK `event_id`; FKs to terminal, store, batch; `UNIQUE (terminal_id, terminal_sequence)`; six-value `event_type` check; `amount_minor >= 0`; `payload`/`payload_sha256` NOT NULL |
| `event_processing_state` | Mutable lifecycle per event | PK + FK `event_id`; seven-state `CHECK`; `attempts` is `NOT NULL DEFAULT 0` with no non-negative `CHECK` |
| `event_dependencies` | Durable return/void → sale prerequisite rows | PK `(dependent_event_id, prerequisite_event_id)`; FK on the dependent event only; two-value type check; three-state status check |

Indexes: `idx_pos_events_reference`, `idx_pos_events_store_occurred`, `idx_pos_events_batch`, `idx_event_dependencies_prerequisite`, plus two partial indexes for the worker claim path — `idx_batches_ready` on `status = 'ACCEPTED'` and `idx_event_state_pending` on the three pending states.

Deliberate choices recorded in the migration itself:

- **No separate `event_identities` table.** `pos_events` already provides global event identity (`event_id` PK) and per-terminal source order (`UNIQUE (terminal_id, terminal_sequence)`); `STACK.md` §5.2 only requires a separate table if payload identity must outlive partitioned event retention, which this non-partitioned assessment schema does not have.
- **`reference_event_id` and `prerequisite_event_id` have no foreign key.** A return or void can arrive before the sale it references; a foreign key would make the parking state of ADR-008 unstorable. Dependency resolution, not the schema, decides when the reference is satisfied.
- **`UNIQUE (terminal_id, batch_id)` looks redundant next to the `batch_id` primary key.** It is kept because `STACK.md` §5.2 defines it and it documents the retry identity a terminal owns.

### D.4 Financial, sales and projection tables (T011, migration `20261204130000`)

| Table | Purpose | Constraints that matter |
|---|---|---|
| `sale_aggregates` | Per-sale mutable state: reference, store, currency, original day, cumulative returns, void flag, version | PK + FK `sale_event_id`; `UNIQUE sale_reference`; `sale_amount_minor >= 0`; `returned_amount_minor <= sale_amount_minor`; four-state `status`; `version` for optimistic concurrency |
| `sale_line_aggregates` | Per-line sold and returned quantity/amount | PK `(sale_event_id, sale_line_id)`; `sold_quantity > 0`; `returned_quantity <= sold_quantity`; `returned_amount_minor <= sold_amount_minor` |
| `financial_postings` | Immutable signed effects; the authoritative source of every total | PK `posting_id`; FK to `pos_events` and `stores`; `UNIQUE (source_event_id, posting_line_key, posting_type)`; `UNIQUE (store_id, partition_sequence)`; `CHECK (posting_business_day >= original_business_day)`; posting-type and category checks; self-FK `reference_posting_id` |
| `business_days` | OPEN/CLOSING/CLOSED per store-day, with `starts_at < closes_at` | PK `(store_id, business_day)`; FK to `stores`; three-state `status`; non-negative unresolved dependency count |
| `business_day_close_records` | Immutable close report with totals snapshot and hash | PK `close_id`; `UNIQUE (store_id, business_day)`; FK to `business_days`; required `totals_snapshot` and `totals_sha256` |
| `projection_generations` | Build lifecycle and content hash per generation | PK `generation_id`; six-state `status`; `source_watermarks` JSONB |
| `active_projection_generation` | The single active generation per projection | PK `projection_name`; FK to `projection_generations` |
| `store_day_totals` | Read-model totals: sales, returns, voids, adjustments, net | PK `(generation_id, store_id, business_day, currency_code)`; FK to generation and store |
| `projection_partition_offsets` | Transactional committed sequence per projection partition | PK `(projection_name, partition_key)` |
| `projection_snapshots` | Snapshot payload, sequence, schema/code version and hash | PK `snapshot_id`; `UNIQUE (projection_name, partition_key, last_committed_sequence)` |

Two constraints go beyond the DDL printed in `STACK.md` §5, because T011 requires the key financial and quantity invariants to be enforced in the database:

- `sale_aggregates.returned_amount_minor <= sale_amount_minor` — a sale cannot report more returned value than it was worth. Only per-line caps existed in §5.3; the aggregate needed the same rule.
- `financial_postings.posting_business_day >= original_business_day` — ADR-010 allows a posting on the original day or on a later open day, never before the event's own day.

The tables follow `STACK.md` exactly otherwise: money and sequence columns are `BIGINT` minor units, `partition_sequence` is unique per store, and totals are keyed by generation/store/day/currency.

### D.5 Gift-card and loyalty tables (T012, migration `20261204140000`)

| Table | Purpose | Constraints that matter |
|---|---|---|
| `gift_cards` | Card currency, signed balance, offline overdraft limit, status, version | PK `card_id`; `max_offline_overdraft_minor >= 0`; four-state `status`; balance is signed on purpose |
| `gift_card_leases` | Bounded, signed offline spending authority | PK `lease_id`; FKs to card/store/terminal; `authorized_minor > 0`; `issued_at < expires_at`; five-state status; `token_hash` only, never the token |
| `gift_card_redemptions` | One row per redemption event, online or offline | PK `redemption_event_id` (FK to `pos_events`); FKs to card/store/terminal and optional lease; `amount_minor > 0`; `mode` and `status` checks |
| `gift_card_ledger_entries` | Immutable card debits/credits | PK `entry_id`; FKs to card and `pos_events`; `UNIQUE (source_event_id, entry_type)`; four-value entry type |
| `loyalty_operations` | Immutable per-operation facts from a replica | PK `operation_event_id` (FK to `pos_events`); `points > 0`; `cumulative_component_after >= 0`; EARN/BURN check |
| `loyalty_counter_components` | Per-customer, per-replica PN-counter components | PK `(customer_id, replica_id)` — one merge target per replica |
| `loyalty_balances` | Merged balance and debt flag per customer | PK `customer_id`; signed `balance_points` so debt is representable |

Notes on the design, all deliberate:

- **Card balances are signed and have no non-negative check.** A reconciled offline overspend must be recordable as a negative balance; clamping it would hide the exposure ADR-015 requires the system to report. The *overdraft limit* is the non-negative column.
- **Lease authorization must be positive.** A zero or negative lease would make the escrow inequality meaningless and could be used to mint authority.
- **`redemption_event_id` is the redemption identity.** It is the terminal-generated event ID, so a retried upload hits the primary key and cannot debit twice.
- **`UNIQUE (source_event_id, entry_type)` on the ledger.** One event may legitimately produce a debit and a later reversal, but not two debits.
- **Loyalty operations store `cumulative_component_after`.** Merging takes the maximum of that value, never a sum, so replaying operations converges instead of double-counting (ADR-016).
- **No trigger maintains `loyalty_balances`.** The merge is application logic (T026); the table only guarantees one row per customer.

### D.6 Migration history

| Version | File | Applied in | Notes |
|---|---|---|---|
| `20261204120000` | `20261204120000_create_core_event_storage.sql` | Local Compose database (58 ms) and every scratch test database | First real migration; adds the six core tables and their indexes. Re-running reports it as already applied. |
| `20261204130000` | `20261204130000_create_financial_sales_projection_schema.sql` | Local Compose database (45 ms) and every scratch test database | Adds the ten financial, sales, business-day and projection tables. Re-running reports it as already applied. |
| `20261204140000` | `20261204140000_create_giftcard_loyalty_schema.sql` | Local Compose database (38 ms) and every scratch test database | Adds the seven gift-card and loyalty tables and the active-lease index. Re-running reports it as already applied. |
| `20261204150000` | `20261204150000_create_posting_immutability_guard.sql` | Local Compose database (17 ms, applied during T021 because it predated the local migration run) and every scratch test database | Trigger rejecting `UPDATE`/`DELETE` on `financial_postings`. |
| `20261204160000` | `20261204160000_create_operational_exception_view.sql` | Local Compose database (21 ms, applied during T021) and every scratch test database | `v_operational_exceptions`: unresolved dependencies with age, and quarantined events. |
| `20261204170000` | `20261204170000_create_business_day_close_guards.sql` | Local Compose database (14 ms) and every scratch test database | Append-only close records, sealed `CLOSED` days, and `CLOSED` requires `closed_at`/`close_hash`. |

### D.7 Planned schema inventory (NOT created)

None. Every table named in `STACK.md` §5 now exists. Later tasks may add columns, indexes or constraints only through new migrations, and any such change is recorded in Section D with its justification.

### D.8 Enforced invariants and how

| Invariant | Enforced by |
|---|---|
| An event cannot reference an unknown store, terminal, or batch | Foreign keys on `pos_events` and `ingestion_batches` |
| A terminal cannot reuse a sequence number | `UNIQUE (terminal_id, terminal_sequence)` |
| One durable record per event identity | `pos_events.event_id` primary key |
| A dependency row cannot be duplicated | Primary key `(dependent_event_id, prerequisite_event_id)` |
| Only defined batch, event, processing, dependency and status values are storable | `CHECK` constraints on every state column |
| Amounts are non-negative integer minor units | `amount_minor BIGINT CHECK (amount_minor >= 0)` |
| Processing state cannot exist without its event | `event_processing_state.event_id` primary key referencing `pos_events` |
| A sale cannot report more returned value than its value | `sale_aggregates.returned_amount_minor <= sale_amount_minor` |
| A sale line cannot be returned beyond its sold quantity or amount | `sale_line_aggregates` `CHECK`s |
| One posting per event line and posting type | `UNIQUE (source_event_id, posting_line_key, posting_type)` |
| One committed sequence per store | `UNIQUE (store_id, partition_sequence)` |
| A posting never lands before its original business day | `CHECK (posting_business_day >= original_business_day)` |
| One close record per store and business day, only for an existing day | `UNIQUE (store_id, business_day)` + foreign key to `business_days` |
| A close record is never updated or deleted | Trigger `business_day_close_records_append_only` (T021) |
| A `CLOSED` business day is never updated or deleted | Trigger `business_days_closed_immutable` (T021) |
| A `CLOSED` day carries its evidence | `CHECK (status <> 'CLOSED' OR (closed_at IS NOT NULL AND close_hash IS NOT NULL))` |
| A financial posting is never updated or deleted | Trigger `financial_postings_append_only` (T019) |
| Totals are unique per generation/store/day/currency | `store_day_totals` primary key |
| One active generation per projection | `active_projection_generation` primary key |
| A snapshot exists once per committed sequence | `UNIQUE (projection_name, partition_key, last_committed_sequence)` |
| A lease can never authorize zero or a negative amount | `gift_card_leases.authorized_minor > 0` |
| A lease cannot expire before it is issued | `CHECK (issued_at < expires_at)` |
| A card's offline overdraft limit is never negative | `gift_cards.max_offline_overdraft_minor >= 0` |
| One redemption effect per source event | `gift_card_redemptions.redemption_event_id` primary key |
| One ledger effect per event and entry type | `UNIQUE (source_event_id, entry_type)` |
| A redemption amount is positive | `amount_minor > 0` |
| One loyalty component per customer and replica | `loyalty_counter_components` primary key |
| One loyalty balance row per customer | `loyalty_balances.customer_id` primary key |
| A loyalty operation carries positive points | `loyalty_operations.points > 0` |
| A card balance and a loyalty balance may be negative | Deliberately no non-negative check: overdraft and debt are recorded, not hidden |

Still to be enforced by later tasks: gift-card escrow inequality (application logic under a card-row lock, T024) and totals equal to the aggregation of postings (T027). Each will be added here with its exact constraint, lock, or trigger.

---

### D.9 Shared value-type contracts (no schema change)

T013 adds no migration. The primitives are code-level contracts above the database: `Money` reaches SQL only as a `BIGINT` minor-unit string, event payloads are validated before the T017 insertion, and the business-day helpers compute the values that `pos_events` and `financial_postings` store.

| Contract | Where enforced |
|---|---|
| Money is bigint minor units with one explicit currency | `Money` constructor; a non-bigint amount is rejected at runtime |
| Event amounts and quantities are decimal integer strings | Zod patterns `NON_NEGATIVE_INTEGER` and `POSITIVE_INTEGER` |
| Schema version is exactly 1 | `schemaVersion: z.literal(1)` |
| A sale/return header equals its line total | `posEventSchema` refinement |
| A `return` or `void` names its sale | `posEventSchema` refinement |
| An offline redemption names its lease | `posEventSchema` refinement |
| Payload identity is SHA-256 over canonical JSON | `hashPosEvent` via `hashCanonical` |

The database's `amount_minor >= 0` checks remain the last line of defence; the event schema rejects a negative amount before any write is attempted.

### D.10 Terminal-local SQLite schema (T014)

The simulator's database is a separate store with its own schema; it is not a mirror of PostgreSQL and never replaces it. Migrations are TypeScript strings versioned 1–4 in `local-migrations.ts` and recorded in `PRAGMA user_version`; each applies once inside its own transaction and a newer database is refused. The connection runs in WAL mode with `foreign_keys = ON` and `synchronous = FULL`.

| Table | Purpose |
|---|---|
| `local_transactions` | The immutable locally committed event: identity, terminal/store, allocated sequence, type, occurrence, canonical event JSON and payload hash |
| `event_outbox` | One `PENDING`/`UPLOADING`/`ACKNOWLEDGED` upload row per local transaction, with attempt count and optional batch/acknowledgement fields |
| `terminal_sequence` | One row per terminal holding the last allocated local sequence |
| `offline_leases` | Signed lease state: authorized/spent minor strings, card, terminal, currency, issue/expiry and `ACTIVE`/`CLOSED`/`FENCED` status |

| Invariant | Enforced by |
|---|---|
| One local transaction per event identity | `local_transactions.event_id` primary key |
| A terminal cannot reuse its own sequence, and the pair is lookup-able | `UNIQUE (terminal_id, terminal_sequence)` |
| An outbox row cannot exist without its transaction | `event_outbox.event_id` primary key and foreign key to `local_transactions` |
| Only the three upload states are storable, and attempts cannot be negative | `CHECK` on `status` and `attempt_count >= 0` |
| A sequence row starts at 1 and never goes backwards | `CHECK (last_sequence >= 1)` |
| A lease never authorizes zero or a negative amount | `CHECK (authorized_minor > '0')`, valid because canonical non-negative decimal strings place zero at `'0'` and negatives below it |
| A lease never expires at or before its issue | `CHECK` requires both `julianday()` values to be non-NULL and the expiry to be later. Without the NULL guard a malformed timestamp yields NULL and the CHECK passes; `julianday` also parses the explicit ISO offset, which a text comparison would not |
| Only the three lease states are storable | `CHECK` on `status` |
| An outbox batch can be acknowledged or retried by identity | `idx_event_outbox_batch_id` |
| A retry belongs to the terminal and store that created the event | `LocalEventStore.recordEvent` comparison; the columns are also available for a future SQL check |

Atomicity between a local transaction and its outbox row is not a SQLite constraint; it is the immediate transaction in `LocalEventStore.recordEvent`. `foreign_keys = ON` is required because SQLite accepts dangling references by default, unlike PostgreSQL.

---

## E. API documentation

### E.1 Implemented endpoints

| Method and path | Purpose | Status |
|---|---|---|
| `GET /health/live` | Process liveness; no dependency checks | IMPLEMENTED (T016) |
| `GET /health/ready` | Readiness: `SELECT 1` against PostgreSQL; 503 `DATABASE_UNAVAILABLE` when it fails | IMPLEMENTED (T016) |
| `POST /api/v1/pos/events/batch` | Durable, idempotent batch acceptance (202 new, 200 retry) | IMPLEMENTED (T017) |
| `GET /api/v1/pos/batches/:batchId` | Batch state and processing counts | IMPLEMENTED (T017) |
| `GET /api/v1/pos/events/:eventId` | Immutable event envelope, state, dependencies, postings | IMPLEMENTED (T017) |

Every ingestion route requires a terminal bearer credential and is scoped to that terminal's registered store. Validation and conflict codes are listed in C.17.

### E.2 Planned endpoints (NOT implemented)

Specified in `STACK.md` §6; listed so the contract is discoverable and its absence is explicit.

| Method and path | Purpose | TODO | Status |
|---|---|---|---|
| `GET /api/v1/stores/:storeId/daily-totals` | Store-day totals from active generation | T022 | NOT IMPLEMENTED |
| `GET /api/v1/stores/:storeId/adjustments` | Late adjustments with original day links | T022 | NOT IMPLEMENTED |
| `POST /api/v1/gift-cards/:cardId/leases` | Issue bounded offline lease | T024 | NOT IMPLEMENTED |
| `POST /api/v1/gift-cards/:cardId/redeem` | Exact online redemption | T023 | NOT IMPLEMENTED |
| `POST /api/v1/gift-card-leases/:leaseId/reconcile` | Lease reconciliation and safe close | T025 | NOT IMPLEMENTED |
| `GET /api/v1/gift-cards/:cardId` | Card balance, commitments, exposure | T023–T025 | NOT IMPLEMENTED |
| `GET /api/v1/loyalty/:customerId` | Loyalty totals, balance, debt flag | T026 | NOT IMPLEMENTED |
| `POST/GET /api/v1/admin/projections/rebuild` | Shadow rebuild start and status | T027/T028 | NOT IMPLEMENTED |

---

## F. Important business logic

### F.1 Status of every P2 domain

No P2 financial, gift-card or loyalty effect is implemented. Recording them individually prevents the false impression that "architecture is designed" equals "logic exists".

| Domain | Required behaviour (summary) | Status |
|---|---|---|
| POS event ingestion | Validate batches, persist immutable events, classify duplicates/conflicts | IMPLEMENTED (T017) |
| Duplicate detection and idempotency | Same event ID + hash = no second effect; different hash = conflict | IMPLEMENTED for acceptance (T017); domain effects follow T019+ |
| Sale processing | Sale aggregate and line identities, idempotent creation | NOT IMPLEMENTED |
| Return processing | Cumulative quantity/amount caps, compensating posting | NOT IMPLEMENTED |
| Void processing | Single void per sale; zero net effect or one reversal | NOT IMPLEMENTED |
| Orphan dependency resolution | Durable parking, deterministic resolution when the sale arrives | NOT IMPLEMENTED |
| Business-day calculation and closing | 02:00 local half-open interval, coordinated OPEN→CLOSING→CLOSED | NOT IMPLEMENTED |
| Late-event adjustments | Closed original day posts to next open day as adjustment | NOT IMPLEMENTED |
| Financial journal postings | Immutable signed postings with original/posting day | NOT IMPLEMENTED |
| Online gift-card redemption | Exact debit under card lock, lease-encumbered funds excluded | NOT IMPLEMENTED |
| Offline gift-card escrow | `R <= max(B,0) + L`, per-lease caps, signed lease tokens | NOT IMPLEMENTED |
| Gift-card reconciliation | Fence, validate, debit once, close, release unused authority | NOT IMPLEMENTED |
| Overspend flagging | Negative reconciled balance flagged and reported | NOT IMPLEMENTED |
| Loyalty earning and burning | Unique operations, cumulative per-replica components | NOT IMPLEMENTED |
| PN-counter merging | Component-wise max; convergent under any order | NOT IMPLEMENTED |
| Negative-balance policy | Debt offset before new points become spendable | NOT IMPLEMENTED |
| Read-model projections | Totals derived from postings only | NOT IMPLEMENTED |
| Deterministic rebuilds | Canonical row ordering and SHA-256 over business columns | NOT IMPLEMENTED |
| Snapshots and recovery | Watermark-based snapshot plus tail replay | NOT IMPLEMENTED |

### F.2 Documentation contract for each domain

When a domain is implemented, this section will state: the exact state transitions, the invariant(s) and where they are enforced (constraint, lock, or pure function), the transaction boundary, the idempotency key, the concurrency behaviour, and the failure handling. No entry will be left as a bare reference to a class name.

---

## G. Testing and verification history

### G.1 Test infrastructure

Vitest with V8 coverage. Unit tests are colocated (`src/**/*.test.ts`); PostgreSQL integration tests are colocated `*.integration.test.ts` and create/drop a UUID-named scratch database, skipping loudly when PostgreSQL is unreachable. There are no concurrency, replay, or failure-injection harnesses yet.

### G.2 T001 verification (executed 2026-12-04 on the development machine)

| # | Check | Command | Expected | Actual | Result |
|---|---|---|---|---|---|
| 1 | Repository visibility | `curl -s https://api.github.com/repos/Yashvanth-7353/Aptos_P2_Offline_POS_ledger` | `"private": true` | `"private": false`, `"visibility": "public"` | **FAIL** |
| 2 | Ignore rules per representative path | `git check-ignore -v --no-index <path>` for 15 paths | each path matched by intended rule | 15/15 matched; `.env.example` correctly **not** ignored | PASS |
| 3 | Working tree contents | `git status --short` | only intended new files | one untracked `.gitignore` (before commit) | PASS |
| 4 | Tracked file inventory | `git ls-files` | no secrets, no generated files | five project documents only | PASS |
| 5 | Credential-shaped string scan | `git grep -nIiE '(password|secret|api[_-]?key|bearer \|token\|PRIVATE KEY)'` over tracked files | no real credential values | only documentation prose about secrets/tokens | PASS |
| 6 | `.env.example` stays trackable | `git check-ignore -v --no-index .env.example` | not ignored | reported the negation line, not ignored | PASS |

### G.3 Failures and resolutions

| Failure | Cause | Resolution |
|---|---|---|
| Check 1 (repository private) | The GitHub repository `Yashvanth-7353/Aptos_P2_Offline_POS_ledger` was public | **Resolved by the owner on 2026-12-04.** Visibility was changed to private; the unauthenticated GitHub API now returns `404` (expected for a private repository), and the branch was pushed. |

### G.4 T002 verification (executed 2026-12-04 on the development machine)

| # | Check | Command | Expected | Actual | Result |
|---|---|---|---|---|---|
| 1 | Runtime version | `node --version` | Node 24.x | `v24.19.0` | PASS |
| 2 | Package-manager version | `npm --version` | matches the recorded pin | `12.0.2` | PASS |
| 3 | `.nvmrc` content | `cat .nvmrc` | `24` | `24` | PASS |
| 4 | Lockfile generation | `npm install --package-lock-only --no-audit --no-fund` | lockfile written, no `node_modules` | `up to date in 15s`; `package-lock.json` with `lockfileVersion: 3`, no dependencies | PASS |
| 5 | Lockfile installable | `npm ci --no-audit --no-fund` | exit 0 from the committed lockfile | exit 0, `up to date in 574ms` | PASS |
| 6 | Manifest fields | inspection of `package.json` | name, private, engines, packageManager | all present; no dependencies, no scripts | PASS |
| 7 | Working tree | `git status --short` | only intended new files | `.nvmrc`, `package.json`, `package-lock.json` untracked, nothing else | PASS |

### G.5 T003 verification (executed 2026-12-04 on the development machine)

| # | Check | Command | Expected | Actual | Result |
|---|---|---|---|---|---|
| 1 | Baseline typecheck | `npm run typecheck` | exit 0 | exit 0 | PASS |
| 2 | `noUncheckedIndexedAccess` is active | temporary probe in `src/`, `npm run typecheck` | `TS2322` for `number \| undefined` | `TS2322: Type 'number \| undefined' is not assignable to type 'number'`, exit 2 | PASS |
| 3 | `exactOptionalPropertyTypes` is active | temporary probe in `src/`, `npx tsc -p tsconfig.json --noEmit` | `TS2375`/`TS2379` | `TS2375: ... with 'exactOptionalPropertyTypes: true'`, exit 2 | PASS |
| 4 | Probe removed, tree still compiles | `npm run typecheck` | exit 0 | exit 0 | PASS |
| 5 | Explicit build output | `npm run build` | `dist/` with js, d.ts, maps | `dist/shared/service-info.{js,d.ts,d.ts.map,js.map}`, exit 0 | PASS |
| 6 | Emitted artifact is valid ESM | `node -e "import('./dist/shared/service-info.js')..."` | loads and prints the constant | `runtime loaded: aptos-p2-pos-ledger` | PASS |
| 7 | Effective options are the intended ones | `npx tsc -p tsconfig.json --showConfig` | strict flags true, `rootDir ./src`, `outDir ./dist` | all present as configured; no strict option false | PASS |
| 8 | Generated output stays out of Git | `git status --short` | `dist/`, `node_modules/` absent | only `package.json`, `package-lock.json`, `tsconfig.json`, `src/` listed | PASS |

### G.6 T004 verification (executed 2026-12-04 on the development machine)

| # | Check | Command | Expected | Actual | Result |
|---|---|---|---|---|---|
| 1 | Toolchain resolves | `npm ls eslint typescript-eslint prettier` | no invalid peer dependencies | one deduped `eslint@10.16.0`; no invalid peers reported | PASS |
| 2 | `no-explicit-any` fires | probe file in `src/`, `npx eslint src/shared/__lint_probe.ts` | error | `1:22 error Unexpected any ... @typescript-eslint/no-explicit-any` | PASS |
| 3 | Type-aware rule fires | same probe with an unawaited promise | error | `7:1 error Promises must be awaited ... @typescript-eslint/no-floating-promises`, exit 1 | PASS |
| 4 | Probe removed, lint clean | `npm run lint` | exit 0 | exit 0 | PASS |
| 5 | Formatting contract | `npm run format:check` | exit 0 | `All matched files use Prettier code style!`, exit 0 | PASS |
| 6 | Earlier gates unaffected | `npm run typecheck`, `npm run build` | exit 0 | both exit 0 | PASS |
| 7 | Only intended files changed | `git status --short` | config files + manifests | `.gitattributes`, `.prettierignore`, `.prettierrc.json`, `eslint.config.js`, `package.json`, `package-lock.json` | PASS |

### G.7 T005 verification (executed 2026-12-04 on the development machine)

| # | Check | Command | Expected | Actual | Result |
|---|---|---|---|---|---|
| 1 | Headless test run | `CI=true npm test` | tests pass, non-zero only on failure | `1 passed (1)` files, `2 passed (2)` tests, exit 0 | PASS |
| 2 | Coverage script | `npm run test:coverage` | report generated, exit 0 | exit 0; `All files 100%` statements/branches/functions/lines | PASS |
| 3 | Tests are typechecked | `npm run typecheck` | exit 0 including `*.test.ts` | exit 0 | PASS |
| 4 | Tests linted | `npm run lint` | exit 0 | exit 0 | PASS |
| 5 | Tests formatted | `npm run format:check` | exit 0 | exit 0 | PASS |
| 6 | Tests excluded from build | `npm run build` then `find dist -type f` | no `*.test.js` | only `dist/shared/service-info.{js,d.ts,js.map,d.ts.map}` | PASS |
| 7 | Coverage output ignored | `git status --short` | `coverage/` absent | only `package.json`, `package-lock.json`, `tsconfig.build.json`, `src/shared/service-info.test.ts` | PASS |

`test:watch` was **not executed**: it is an interactive watcher that never exits, so running it in this non-interactive session would only prove that it can be started. Its script content (`vitest`) is the documented Vitest watch entry point, and the non-watch sibling is verified above.

### G.8 T006 verification (executed 2026-12-04 on the development machine)

| # | Check | Command | Expected | Actual | Result |
|---|---|---|---|---|---|
| 1 | Only intended directories exist | `find src migrations -type d` | documented layers only | `src`, `src/api`, `src/bootstrap`, `src/modules`, `src/shared`, `src/workers`, `migrations` | PASS |
| 2 | No empty placeholder directory | `find src migrations -type f` | every directory holds real content | each directory contains a README or source file; no `.gitkeep` | PASS |
| 3 | Tests unaffected | `npm test` | 2 passing | `Test Files 1 passed (1)`, `Tests 2 passed (2)`, exit 0 | PASS |
| 4 | Lint unaffected | `npm run lint` | exit 0 | exit 0 | PASS |
| 5 | Formatting unaffected | `npm run format:check` | exit 0 | exit 0 | PASS |
| 6 | Typecheck unaffected | `npm run typecheck` | exit 0 | exit 0 | PASS |
| 7 | Working tree | `git status --short` | only the new skeleton paths | `migrations/`, `src/README.md`, `src/api/`, `src/bootstrap/`, `src/modules/`, `src/workers/` | PASS |

### G.9 T007 verification (executed 2026-12-04 on the development machine)

| # | Check | Command | Expected | Actual | Result |
|---|---|---|---|---|---|
| 1 | Unit tests | `npm test` | all pass | `Test Files 2 passed (2)`, `Tests 14 passed (14)`, exit 0 | PASS |
| 2 | Typecheck | `npm run typecheck` | exit 0 | exit 0 | PASS |
| 3 | Lint | `npm run lint` | exit 0 | exit 0 | PASS |
| 4 | Formatting | `npm run format:check` | exit 0 | exit 0 after `npm run format` corrected `app-config.ts` | PASS |
| 5 | Build | `npm run build` | exit 0 | exit 0 | PASS |
| 6 | Fail fast on invalid config | built loader with `loadConfig({})` | throws with every missing variable named | `ConfigurationError` listing `DATABASE_URL`, `TERMINAL_TOKEN_SECRET`, `LEASE_HMAC_SECRET`; no secret values printed | PASS |
| 7 | `.env.example` is valid | `node --env-file=.env.example` + `loadConfig()` | parses successfully | `{"nodeEnv":"development","logLevel":"debug","apiPort":3001,"batchMaxEvents":500,"batchMaxBytes":1048576}` | PASS |

### G.10 T008 verification (executed 2026-12-04 on the development machine)

| # | Check | Command | Expected | Actual | Result |
|---|---|---|---|---|---|
| 1 | Full suite | `npm test` | all pass | `Test Files 3 passed (3)`, `Tests 23 passed (23)` | PASS |
| 2 | Typecheck | `npm run typecheck` | exit 0 | exit 0 (after fixing the `LogLevel` reference) | PASS |
| 3 | Lint | `npm run lint` | exit 0 | exit 0 | PASS |
| 4 | Formatting | `npm run format:check` | exit 0 | exit 0 | PASS |
| 5 | Build | `npm run build` | exit 0 | exit 0 | PASS |
| 6 | Real output contains no secrets | built logger with `token` and `lease.leaseToken` | `[REDACTED]`, no raw values | `"token":"[REDACTED]","lease":{"leaseToken":"[REDACTED]"}` | PASS |

| Failure | Cause | Resolution |
|---|---|---|
| `TS2304: Cannot find name 'LogLevel'` in `app-config.ts` | Moving `LogLevel` to `shared/logging` removed the local alias still referenced by `AppConfig`, and Vitest transpiles without type checking so tests stayed green | Imported `type LogLevel`, re-exported it, re-ran typecheck, tests, lint, format and build |

No test was skipped silently, and no check is reported as passing that did not run.

### G.11 T009 verification (executed 2026-12-04 on the development machine)

Environment: Windows, Git Bash, Node `v24.19.0`, npm `12.0.2`, Docker `29.7.2`, Docker Compose `v5.4.0`, PostgreSQL `18.7` in the compose container.

| # | Check | Command | Expected | Actual | Result |
|---|---|---|---|---|---|
| 1 | Database starts and becomes healthy | `docker compose up -d postgres` then poll `docker inspect -f '{{.State.Health.Status}}'` | `healthy` | container started; `healthy` after 2 s | PASS |
| 2 | Server version is 18.x | `docker compose exec postgres postgres --version` | `18.x` | `postgres (PostgreSQL) 18.7` | PASS |
| 3 | Data survives a restart | insert a probe row, `docker compose restart postgres`, select it | row still present | `1 | written-before-restart` | PASS |
| 4 | Data survives container re-creation with the pinned image | `docker compose up -d postgres` after changing the image tag, then select | data present | `schema_migrations` retained, 0 history rows | PASS |
| 5 | Pool acquires and releases a real connection | `npm test` (integration suite) | pass | connection reports the scratch database | PASS |
| 6 | Failed unit of work rolls back | integration test | no row, original error | `rejects.toThrow('deliberate failure')`, count stayed 1 | PASS |
| 7 | Migration applies once, second run reports it applied | `runMigrations` twice in the integration suite | 1 applied, then 0 applied / 1 already applied | exactly that; the migration's `INSERT` ran once | PASS |
| 8 | Edited applied migration is refused | integration test | `MIGRATION_CHECKSUM_MISMATCH` | that code | PASS |
| 9 | Failing migration leaves nothing behind | integration test | table absent, no history row | `to_regclass` null, 0 rows | PASS |
| 10 | Migration CLI runs against the container | `npm run db:migrate` (twice) with env vars | exit 0, JSON report | exit 0 both times; `discovered: 0` | PASS |
| 11 | Missing configuration fails fast | `npm run db:migrate` without env | non-zero, names variables, no values | exit 1, `ConfigurationError` listing the three variables | PASS |
| 12 | Full suite | `npm test` | all pass | `Test Files 6 passed (6)`, `Tests 45 passed (45)` | PASS |
| 13 | Typecheck | `npm run typecheck` | exit 0 | exit 0 | PASS |
| 14 | Lint | `npm run lint` | exit 0 | exit 0 | PASS |
| 15 | Formatting | `npm run format:check` | exit 0 | exit 0 | PASS |
| 16 | Build | `npm run build` | exit 0 | exit 0 | PASS |

| Failure | Cause | Resolution |
|---|---|---|
| PostgreSQL 18 container would exit on the pre-18 volume path | PostgreSQL 18 moved `PGDATA` to `/var/lib/postgresql/18/docker` and the image's declared volume to `/var/lib/postgresql` | Mounted the named volume at `/var/lib/postgresql` and documented the reason in `compose.yaml` |
| `npm run db:migrate` exited 1 with a raw stack trace | No `.env` exists in the repository, so `loadConfig` correctly rejected the environment, but the CLI let the error escape before the logger existed | Caught the configuration error in the CLI and printed its variable list to stderr, returning exit 1 |

No check in this table was inferred. The integration tests were not skipped: the suite would have printed a skip warning and the run would have reported 37 tests instead of 45.

### G.12 T010 verification (executed 2026-12-04 on the development machine)

| # | Check | Command | Expected | Actual | Result |
|---|---|---|---|---|---|
| 1 | Migration applies to the development database | `npm run db:migrate` | applied 1 | `version: 20261204120000`, `executionMs: 58`, exit 0 | PASS |
| 2 | Second run does not reapply it | `npm run db:migrate` | applied 0, already applied 1 | `applied: []`, `alreadyApplied: 1`, exit 0 | PASS |
| 3 | All six core tables exist | `docker compose exec postgres psql -c '\dt'` | 6 tables + `schema_migrations` | seven rows listed | PASS |
| 4 | Constraints present in the live database | `SELECT conname, contype FROM pg_constraint WHERE conrelid = 'pos_events'::regclass` | PK, 3 FKs, unique, 2 checks | `pos_events_pkey` (p), three `_fkey` (f), `pos_events_terminal_id_terminal_sequence_key` (u), `pos_events_event_type_check` and `pos_events_amount_minor_check` (c) | PASS |
| 5 | Unknown store/terminal/batch/event rejected | integration tests | SQLSTATE `23503` | four rejections with `23503` | PASS |
| 6 | Duplicate event identity and sequence reuse rejected | integration tests | SQLSTATE `23505` | both rejections with `23505` | PASS |
| 7 | Duplicate dependency row rejected | integration test | SQLSTATE `23505` | rejection with `23505` | PASS |
| 8 | Invalid states, event type, negative amount, zero event count rejected | integration tests | SQLSTATE `23514` | five rejections with `23514` | PASS |
| 9 | Unresolved reference remains storable | integration test | insert succeeds | `reference_event_id` stored for a random sale id | PASS |
| 10 | Required indexes exist | integration test on `pg_indexes` | six indexes | all six present; both worker indexes contain `WHERE` | PASS |
| 11 | Full suite | `npm test` | all pass | `Test Files 7 passed (7)`, `Tests 57 passed (57)` | PASS |
| 12 | Typecheck | `npm run typecheck` | exit 0 | exit 0 | PASS |
| 13 | Lint | `npm run lint` | exit 0 | exit 0 | PASS |
| 14 | Formatting | `npm run format:check` | exit 0 | exit 0 | PASS |
| 15 | Build | `npm run build` | exit 0, no test or `testing/` output | exit 0; `find dist -path '*testing*' -o -name '*.test.js'` returned nothing | PASS |

| Failure | Cause | Resolution |
|---|---|---|
| `Cannot find module '../../logging/logger.js'` in both integration suites | After moving imports onto the harness, the logger path was one directory too high and the sibling `database.js` imports were left at `../` | Corrected the specifiers to `../logging/logger.js`, `./database.js` and `./migrations.js`, then re-ran the suite (57 passing) |

No test was skipped: the two database suites would have printed a skip warning and the suite total would have been 37.

### G.13 T011 verification (executed 2026-12-04 on the development machine)

| # | Check | Command | Expected | Actual | Result |
|---|---|---|---|---|---|
| 1 | Second migration applies | `npm run db:migrate` | applied 1 | `version: 20261204130000`, `executionMs: 45`, exit 0 | PASS |
| 2 | Re-run is a no-op | `npm run db:migrate` | applied 0, already applied 2 | `applied: []`, `alreadyApplied: 2`, exit 0 | PASS |
| 3 | Tables created | `SELECT count(*) FROM pg_tables WHERE schemaname='public'` | 17 | 17 | PASS |
| 4 | Migration history | `SELECT version, name FROM schema_migrations` | both versions | `20261204120000`, `20261204130000` | PASS |
| 5 | Posting links to its source event | integration test | SQLSTATE `23503` | rejected with `23503` | PASS |
| 6 | Business days required and ordered | integration tests | `23502`, then `23514` | both codes | PASS |
| 7 | Duplicate posting identity rejected | integration test | `23505` | `23505` | PASS |
| 8 | Per-store sequence unique, per-store only | integration test | `23505`, then success | rejected in same store, accepted in another | PASS |
| 9 | Money is exact 64-bit `BIGINT` | integration test + `information_schema` | 11 money/sequence columns, all `bigint`; exact round-trip | `9007199254740993` returned unchanged | PASS |
| 10 | Over-return rejected | integration tests | `23514` x2 | quantity and amount both rejected | PASS |
| 11 | Negative sale amount and unknown status rejected | integration test | `23514` x2 | both rejected | PASS |
| 12 | Inverted business day rejected | integration test | `23514` | `23514` | PASS |
| 13 | One close record per store/day, existing day only | integration test | success, `23505`, `23503` | exactly that | PASS |
| 14 | Totals unique per generation/store/day/currency | integration test | `23505` on duplicate | `23505` | PASS |
| 15 | Active pointer and snapshot uniqueness | integration tests | `23503`, `23505` | both codes | PASS |
| 16 | Unknown generation status rejected | integration test | `23514` | `23514` | PASS |
| 17 | Full suite | `npm test` | all pass | `Test Files 8 passed (8)`, `Tests 71 passed (71)` | PASS |
| 18 | Typecheck, lint, format, build | `npm run typecheck`, `lint`, `format:check`, `build` | exit 0 | all exit 0 | PASS |

| Failure | Cause | Resolution |
|---|---|---|
| Five failing tests on the first run | Three assertions expected `undefined` from `pool.query` (it resolves a `Result`); the money-column count was miscounted as 13 instead of 11; the other-store posting reused a line key already used for the same event, so the identity constraint fired instead of the sequence rule | Asserted `rowCount`, corrected the count to 11, gave the other-store posting its own line key; suite then passed 71/71 |

No test was skipped: the third database suite would have printed a skip warning and the total would have been 57.

### G.14 T012 verification (executed 2026-12-04 on the development machine)

| # | Check | Command | Expected | Actual | Result |
|---|---|---|---|---|---|
| 1 | Third migration applies | `npm run db:migrate` | applied 1 | `version: 20261204140000`, `executionMs: 38`, exit 0 | PASS |
| 2 | Re-run is a no-op | `npm run db:migrate` | applied 0, already applied 3 | `applied: []`, `alreadyApplied: 3`, exit 0 | PASS |
| 3 | Tables created | `SELECT count(*) FROM pg_tables WHERE schemaname='public'` | 24 | 24 | PASS |
| 4 | Migration history | `SELECT version FROM schema_migrations` | three versions | all three listed | PASS |
| 5 | Non-positive lease rejected | integration test | `23514` x2 | zero and negative both rejected | PASS |
| 6 | Inverted lease window rejected | integration test | `23514` | `23514` | PASS |
| 7 | Unknown lease status / unknown card rejected | integration tests | `23514`, `23503` | both codes | PASS |
| 8 | Signed card balance accepted, bad limit/status rejected | integration test | success, `23514` x2 | `-500 OVERDRAWN` stored; bad limit and status rejected | PASS |
| 9 | Redemption amount, mode, status validated | integration test | `23514` x3 | all three rejected | PASS |
| 10 | Redemption identity and lease reference | integration test | success then `23505`; missing lease `23503` | exactly that | PASS |
| 11 | Ledger effect unique per event and type | integration test | success then `23505`; other type allowed | exactly that | PASS |
| 12 | Loyalty operation validation | integration test | `23514` x3, then `23505` on duplicate | exactly that | PASS |
| 13 | One component per customer/replica | integration test | success, `23505`, success | exactly that | PASS |
| 14 | Loyalty balance signed, one row per customer | integration test | `-100` stored, duplicate `23505` | `-100`, `has_debt = true`, duplicate rejected | PASS |
| 15 | Full suite | `npm test` | all pass | `Test Files 9 passed (9)`, `Tests 81 passed (81)` | PASS |
| 16 | Typecheck, lint, format, build | `npm run typecheck`, `lint`, `format:check`, `build` | exit 0 | all exit 0 | PASS |

| Failure | Cause | Resolution |
|---|---|---|
| T011 suite failed after adding the third migration | It asserted the exact applied-version list, so any later migration broke it | Changed the assertion to check membership (`arrayContaining`) and re-ran the suite, 81/81 passing |

No test was skipped: the fourth database suite would have printed a skip warning and the total would have been 71.

### G.15 T013 verification (executed 2026-12-04 on the development machine)

| # | Check | Command / test | Expected | Actual | Result |
|---|---|---|---|---|---|
| 1 | Exact bigint round-trip | money unit test | `9007199254740993n` preserved | exact via `parse`/`toJSON` and JSON round-trip | PASS |
| 2 | Currency mismatch refused | money unit test | throws | `BUSINESS_RULE_VIOLATION` with both codes | PASS |
| 3 | Currency format | money unit test | throws | `usd`, `US`, `USDX` rejected | PASS |
| 4 | Canonical hash independent of key order | hashing unit test | equal strings and hashes | equal | PASS |
| 5 | SHA-256 vector | hashing unit test | FIPS `abc` digest | exact 64-hex digest | PASS |
| 6 | Unsupported JSON values rejected | hashing unit test | throws | `NaN`, `Infinity`, bigint, `undefined`, function, circular rejected | PASS |
| 7 | Invalid event payloads rejected | event unit tests | `VALIDATION_ERROR` with paths | missing reference, empty lines, duplicate line ids | PASS |
| 8 | Unknown event type and schema version rejected | event unit test | rejected | `refund` and version 2 rejected | PASS |
| 9 | Numeric/negative amounts rejected | event unit test | rejected | number, `12.50` and `-1250` rejected | PASS |
| 10 | Cutoff boundary | business-day unit tests | 01:59:59 previous; 02:00 new; 02:00:01 new | exact | PASS |
| 11 | Non-UTC zone | business-day unit test | Kolkata dates | 20:29:59Z → previous; 20:30:00Z → next | PASS |
| 12 | DST spring-forward and fall-back | business-day unit tests | 23–25 h half-open window, no day loss | both transitions pass | PASS |
| 13 | Stable error mapping | `error-response` unit tests | all 16 codes mapped | 400/401/403/404/409/422/429/500/503 | PASS |
| 14 | Unexpected errors leak nothing | `error-response` unit tests | generic 500 | message, SQL and stack absent | PASS |
| 15 | Full suite | `npm test` | all pass | `Test Files 15 passed (15)`, `Tests 135 passed (135)` | PASS |
| 16 | Typecheck, lint, format, build | `npm run typecheck`, `lint`, `format:check`, `build` | exit 0 | all exit 0 | PASS |

No test was skipped: the four database suites report actual execution against PostgreSQL.

### G.16 T014 verification (executed 2026-12-04 on the development machine)

| # | Check | Command / test | Expected | Actual | Result |
|---|---|---|---|---|---|
| 1 | Commit stores transaction and outbox together | unit test | sequence `1`, one row each, `PENDING` | exactly that, `attempt_count` 0 | PASS |
| 2 | Forced failure before commit leaves neither | unit test | no rows, no consumed sequence | zero transactions/outbox/sequence rows; next event gets `1` | PASS |
| 3 | Restart does not reuse identity or sequence | unit test | `2`, original preserved | reopened file continued at `2`; first row/hash unchanged | PASS |
| 4 | Retry preserves the original | unit test | one row, same identity/sequence/hash | exactly that | PASS |
| 5 | Different payload under the same ID rejected | unit test | `EVENT_ID_PAYLOAD_CONFLICT` | thrown; stored hash and JSON unchanged | PASS |
| 6 | Sequences are per terminal | unit test | `1,2` then `1` | exactly that | PASS |
| 7 | Fresh database applies every migration once | unit test | version 4, four tables | version 4; reopening is a no-op | PASS |
| 8 | Newer database refused and handle released | unit test | `VALIDATION_ERROR`, file deletable | refused; Windows cleanup then succeeded | PASS |
| 9 | Retry from another terminal or store rejected | unit test | `EVENT_ID_PAYLOAD_CONFLICT` | rejected; one local transaction remains | PASS |
| 10 | Lease state checks | unit test | zero, expired and malformed rejected | `CHECK constraint failed` for all, including a `+05:30` expiry and `not-a-timestamp` | PASS |
| 11 | Full suite | `npm test` | all pass | `Test Files 18 passed (18)`, `Tests 157 passed (157)` | PASS |
| 12 | Typecheck, lint, format, build | `npm run typecheck`, `lint`, `format:check`, `build` | exit 0 | all exit 0 | PASS |

No test was skipped: the simulator suites ran against real SQLite files in the system temp directory and the database suites against PostgreSQL.

### G.17 T015 verification (executed 2026-12-04 on the development machine)

| # | Check | Command / test | Expected | Actual | Result |
|---|---|---|---|---|---|
| 1 | Offline events survive a restart | acceptance test | 3 pending, no send | 3 pending before and after reopening the file | PASS |
| 2 | Acknowledgement requires durable acceptance | acceptance test | acknowledged after resolve | `ACKNOWLEDGED`, one send, `acknowledged_at` set, still acknowledged after restart | PASS |
| 3 | Lost response retries the identical batch | acceptance test | same batch ID/event IDs/hash | equal; 2 rows still pending with 1 attempt before the retry | PASS |
| 4 | No immediate retry storm | acceptance test | second call is `IDLE` | `IDLE`, no second send before the delay | PASS |
| 5 | Batch identity survives a restart | acceptance test | same batch ID and hash | equal | PASS |
| 6 | Event-count bound | acceptance test | 2, 2, 1 with distinct batches | exactly that; all 5 original IDs sent once | PASS |
| 7 | Byte bound | acceptance test | 1 event per batch, rest kept | acknowledged 1, then the next batch carries the remaining event | PASS |
| 8 | Conflict is surfaced, not acknowledged | acceptance test | `SCHEDULED` with the code, rows pending | `EVENT_ID_PAYLOAD_CONFLICT`; 2 rows `PENDING` | PASS |
| 9 | Backoff policy | 5 unit tests | doubles, caps, jitter bounded, min 1 ms, invalid attempt rejected | all pass | PASS |
| 10 | Full suite | `npm test` | all pass | `Test Files 18 passed (18)`, `Tests 157 passed (157)` | PASS |
| 11 | Typecheck, lint, format, build | `npm run typecheck`, `lint`, `format:check`, `build` | exit 0 | all exit 0 | PASS |

No test was skipped: the uploader suites used real SQLite files and a fake transport, and the database suites used PostgreSQL.

### G.18 T016 verification (executed 2026-12-04 on the development machine)

| # | Check | Command / test | Expected | Actual | Result |
|---|---|---|---|---|---|
| 1 | API starts locally | `node dist/main.js api` | listening | listened on port 3101 | PASS |
| 2 | Liveness | `curl /health/live` | 200 `ok` | 200 `{"status":"ok"}` | PASS |
| 3 | Readiness with PostgreSQL | `curl /health/ready` | 200 ready with latency | 200, `latencyMs: 20` | PASS |
| 4 | Readiness without PostgreSQL | same process, port 5999 | 503 `DATABASE_UNAVAILABLE` | exactly that; liveness still 200 | PASS |
| 5 | Server-assigned request ID | `app.test.ts` + `curl -D -` | UUID header, inbound ID ignored | test: `caller-chosen` replaced by a UUID; curl: a UUID header | PASS |
| 6 | Unknown token | integration test | 401 | `UNAUTHENTICATED_TERMINAL` | PASS |
| 7 | Revoked terminal | integration test | 401 | same code as unknown | PASS |
| 8 | Inactive store | integration test | 403 | `TERMINAL_NOT_AUTHORIZED_FOR_STORE` | PASS |
| 9 | Store mismatch in path | preHandler test | 403 | 403 with the store code | PASS |
| 10 | Only the hash is stored | integration test | hash equals SHA-256, not the token | exactly that | PASS |
| 11 | Token never logged | unit test | token absent from captured logs | absent | PASS |
| 12 | Compose service | `docker compose build api`, `up -d api`, `curl` | healthy, health 200 | built, healthy, live/ready 200 | PASS |
| 13 | Full suite | `npm test` | all pass | `Test Files 21 passed (21)`, `Tests 174 passed (174)` | PASS |
| 14 | Typecheck, lint, format, build | `npm run typecheck`, `lint`, `format:check`, `build` | exit 0 | all exit 0 | PASS |

No test was skipped: the authentication suite created a scratch database and the app tests used `inject` against the production app.

### G.19 T017 verification (executed 2026-12-04 on the development machine)

| # | Check | Command / test | Expected | Actual | Result |
|---|---|---|---|---|---|
| 1 | New batch commits batch, events and state | integration test | `created`, 2 accepted, 2 `RECEIVED` | exactly that | PASS |
| 2 | Identical retry writes nothing | integration test | `created: false`, one batch, one event | exactly that | PASS |
| 3 | Same batch ID, different hash | integration test + HTTP | `BATCH_ID_CONFLICT` | 409, original unchanged | PASS |
| 4 | Same event ID and hash in a new batch | integration test | duplicate, no second event | accepted 0 / duplicate 1; event keeps its original batch | PASS |
| 5 | Same event ID, different hash | integration test + HTTP | `EVENT_ID_PAYLOAD_CONFLICT`, whole batch rolled back | 409; batch absent from the database | PASS |
| 6 | Terminal sequence reused by another event | integration test | `BUSINESS_RULE_VIOLATION`, rollback | 422; batch absent | PASS |
| 7 | Two API instances race the same batch | integration test (two pools) | one durable batch | one `created`, one retry; 1 batch, 2 events | PASS |
| 8 | Malformed batch commits no rows | HTTP + SQL | 400 and zero rows | `events.0.amountMinor`; malformed batch absent, totals unchanged | PASS |
| 9 | Event-count and byte bounds | domain and HTTP tests | rejected at the bound | 1-event limit and 513-byte body both rejected | PASS |
| 10 | Batch/event reads are store-scoped | integration test | other store sees nothing | `undefined` → 404 over HTTP | PASS |
| 11 | Read routes report committed state | HTTP | status, counts, envelope, `RECEIVED` | exactly that | PASS |
| 12 | Server hash equals the simulator's payload hash | `node` over the built modules | equal | `4781f3fa…8e5e71` both ways | PASS |
| 13 | Full suite | `npm test` | all pass | `Test Files 24 passed (24)`, `Tests 203 passed (203)` | PASS |
| 14 | Typecheck, lint, format, build | `npm run typecheck`, `lint`, `format:check`, `build` | exit 0 | all exit 0 | PASS |

No test was skipped: the ingestion suite created a scratch database, and the HTTP checks ran against a separate throw-away database that was dropped afterwards.

### G.20 T018 verification (executed 2026-12-04 on the development machine)

| # | Check | Test | Expected | Actual | Result |
|---|---|---|---|---|---|
| 1 | Claim, apply and complete atomically | integration | `COMPLETED`, 2 applied, attempt 1 | exactly that; `completed_at` set | PASS |
| 2 | Unsettled events keep the batch pending | integration | `COMPLETED_WITH_PENDING` | status and counts agree | PASS |
| 3 | Forced failure leaves no effect | integration (processor writes then throws) | event still `RECEIVED` | no `APPLIED` survived; batch `FAILED_RETRYABLE` | PASS |
| 4 | Another worker retries the failed batch | integration | second attempt succeeds | `COMPLETED` with 2 attempts; events applied | PASS |
| 5 | Attempt bound | integration with `maxAttempts: 2` | retry then final | `FAILED_FINAL` at attempt 2; no further claim | PASS |
| 6 | Permanent failure | integration | immediate final | `FAILED_FINAL`, attempt 1, event untouched | PASS |
| 7 | Two workers, one batch | integration (two pools) | one completes, one idle | exactly that; attempt count 1 | PASS |
| 8 | Two workers, two batches | integration (two pools) | no overlap | two distinct batch IDs completed | PASS |
| 9 | Shutdown | integration | no new claim, in-flight finishes | one completed, two left `ACCEPTED`, loops exited | PASS |
| 10 | Composition root | integration through `startWorker` | processes then closes | batch completed; `stop()` idempotent; pool closed | PASS |
| 11 | Full suite | `npm test` | all pass | `Test Files 25 passed (25)`, `Tests 212 passed (212)` | PASS |
| 12 | Typecheck, lint, format, build | `npm run typecheck`, `lint`, `format:check`, `build` | exit 0 | all exit 0 | PASS |

No test was skipped: every worker test ran against a scratch PostgreSQL database and used real row locks.

### G.21 T019 verification (executed 2026-12-04 on the development machine)

| # | Check | Test / command | Expected | Actual | Result |
|---|---|---|---|---|---|
| 1 | One aggregate, line and posting per sale | integration | all present with the sale's amount | exactly that; sequence `1` | PASS |
| 2 | Projection updated in the same transaction | integration | sales/net equal the sale | `1250`/`1250` | PASS |
| 3 | Duplicate processing has one effect | integration (batch reset and reprocessed) | one aggregate, one posting, unchanged totals | exactly that; sequence stays `1` | PASS |
| 4 | Two sales aggregate correctly | integration + oracle | projection equals the independent oracle | equal | PASS |
| 5 | Business-day boundary | integration | 01:59 local → previous day, 02:00 → next | `2026-12-03` / `2026-12-04` | PASS |
| 6 | Other event types are not settled | integration (sale + return) | sale applied, return untouched, batch pending | `COMPLETED_WITH_PENDING`, 1 pending | PASS |
| 7 | Reused sale reference | integration | permanent failure, first sale untouched | `FAILED_FINAL`, `BUSINESS_RULE_VIOLATION` | PASS |
| 8 | Postings are immutable | integration (SQL `UPDATE`/`DELETE`) | both rejected | trigger raised `append-only`; amount unchanged | PASS |
| 9 | Real worker role | `node dist/main.js worker` against a scratch database | batch completed with effects | `COMPLETED`; 1 aggregate, 1 posting, totals correct | PASS |
| 10 | Full suite | `npm test` | all pass | `Test Files 28 passed (28)`, `Tests 227 passed (227)` | PASS |
| 11 | Typecheck, lint, format, build | `npm run typecheck`, `lint`, `format:check`, `build` | exit 0 | all exit 0 | PASS |

No test was skipped: every sales test ran against a scratch PostgreSQL database, and the end-to-end check used a separate throw-away database that was dropped afterwards.

### G.22 T020 verification (executed 2026-12-04 on the development machine)

| # | Check | Test / command | Expected | Actual | Result |
|---|---|---|---|---|---|
| 1 | Return after sale | integration | compensating posting and bucket move | `RETURN -500`, returns `500`, net `750` | PASS |
| 2 | Return before sale | integration (two worker instances) | parked, then settled by the sale | `PENDING_DEPENDENCY` → `APPLIED`, dependency `RESOLVED`, parked batch `COMPLETED` | PASS |
| 3 | Void before sale | integration | sale and reversal, net zero | `SALE 1250` + `VOID_REVERSAL -1250`, net `0`, aggregate `VOIDED` | PASS |
| 4 | Return replay | integration (batch reset) | one posting and one increment | postings stay `SALE`, `RETURN`; returns `500` | PASS |
| 5 | Over-return | integration | rejected, no posting | `REJECTED`/`OVER_RETURN`; totals unchanged | PASS |
| 6 | Cumulative line caps | integration (2 of 2, then a third) | third rejected | first two applied, third `REJECTED`/`OVER_RETURN`, `FULLY_RETURNED` | PASS |
| 7 | Second void | integration | rejected | `REJECTED`/`ALREADY_VOIDED`, one reversal | PASS |
| 8 | Void after partial return | integration | quarantined, no posting | `QUARANTINED`/`SALE_PARTIALLY_RETURNED`, listed by the view | PASS |
| 9 | Unknown sale line | integration | rejected | `REJECTED`/`UNKNOWN_SALE_LINE`, no posting | PASS |
| 10 | Unresolved visibility | integration (view) | row with an age | `UNRESOLVED_DEPENDENCY`, `age_seconds > 0`; row disappears after resolution | PASS |
| 11 | Full suite | `npm test` | all pass | `Test Files 30 passed (30)`, `Tests 243 passed (243)` | PASS |
| 12 | Typecheck, lint, format, build | `npm run typecheck`, `lint`, `format:check`, `build` | exit 0 | all exit 0 | PASS |

No test was skipped: every return/void test ran the real worker against a scratch PostgreSQL database and a later sale was processed by a fresh worker to model a restart. The process-level API + worker run was not repeated for T020; those integration tests exercise the same `BatchWorker` transaction path.

### G.23 T021 verification (executed 2026-12-04 on the development machine)

| # | Check | Test / command | Expected | Actual | Result |
|---|---|---|---|---|---|
| 1 | 01:59:59 local | integration (America/New_York) | previous business day | posting day `2026-12-04` for `2026-12-05T06:59:59Z` | PASS |
| 2 | 02:00:00 local | integration (America/New_York) | new business day | posting day `2026-12-05` | PASS |
| 3 | 02:00:01 local | integration (America/New_York) | new business day | posting day `2026-12-05` | PASS |
| 4 | Non-UTC zone at the cutoff | integration (Asia/Kolkata, +05:30) | 20:29:59Z → `2026-12-04`; 20:30:00Z and 20:30:01Z → `2026-12-05` | exactly that | PASS |
| 5 | Late sale after close | integration | Tuesday `+450`, Monday unchanged | `LATE_ADJUSTMENT/ADJUSTMENTS +450`, original `2026-11-30`, posting `2026-12-01`; Tuesday adjustments/net `450`; Monday record, row and totals byte-identical | PASS |
| 6 | Late return after close | integration | negative adjustment linked to the sale | `-500` on `2026-12-01`, `reference_posting_id` = the sale posting, Monday totals `1250` | PASS |
| 7 | Repeated close | integration | one record, no write | same `close_id`, hash and `closed_at`; `alreadyClosed: true`; one row | PASS |
| 8 | Concurrent close | integration (two transactions) | one consistent record | both returned the same `close_id` and hash; exactly one of them created it | PASS |
| 9 | Failed close | integration (`closeInTransaction` + thrown error) | day stays OPEN, retry succeeds | status `OPEN`, no close record; retry closed with `sales = 1250` | PASS |
| 10 | Unresolved dependency at close | integration | counted, then settled later | snapshot `{count: 1, eventIds: [return]}`; after the sale arrived both posted as adjustments `+1250`/`−500` and the record was unchanged | PASS |
| 11 | Posting before close | integration (two pools, barrier) | close waits, then includes the sale | close blocked ≥300 ms, then `sales = 1250`, posting day `2026-12-04` | PASS |
| 12 | Backlogged batch (ADR-022) | integration: accept, no worker run, then close | the close drains it into its own day | `SALE` on `2026-12-04`, `sales = 1250`, `undrainedBatchCount = 0`, batch `COMPLETED`, event `APPLIED`, no `2026-12-05` totals row | PASS |
| 13 | Wait for an in-flight claim | integration (two pools, barrier on the batch row) | close waits for the claim, then includes the event | close blocked ≥300 ms, then `sales = 1250` and batch `COMPLETED` | PASS |
| 14 | Seal over a backlog | integration (`closeInTransaction`) | refused, nothing written | `BacklogNotDrainedError`; no day row, close record, posting or totals; a later `close()` sealed it with `1250` | PASS |
| 15 | Event accepted after the cutoff | integration (late sale, late return) | still an adjustment | `LATE_ADJUSTMENT` on the next open day, closed day unchanged | PASS |
| 16 | Repeated race | integration (three racing pairs) | no lost or double effect | every event had exactly one `SALE` posting inside the closed day | PASS |
| 17 | Closed-day immutability | integration | UPDATE/DELETE refused | `/is CLOSED and cannot change/`, `/is CLOSED and cannot be deleted/`, `/append-only/`; totals unchanged | PASS |
| 18 | Scheduled close | integration (`BusinessDayCloseWorker.runOnce`) | closes due days only | `2026-11-30` closed, `2026-12-02` still `OPEN` | PASS |
| 19 | Real process role | `node dist/main.js day-close` against a throw-away database | closes the seeded day | `business day closed` log line, `CLOSED`, 64-hex `close_hash`, one close record; database dropped | PASS |
| 20 | Full suite | `npm test` | all pass | `Test Files 33 passed (33)`, `Tests 268 passed (268)` | PASS |
| 21 | Gates | `typecheck`, `lint`, `format:check`, `build` | exit 0 | all exit 0 | PASS |

No test was skipped. The close/post interleavings and the in-flight-claim wait were forced with a barrier rather than relying on timing, and one test repeats the race without a barrier. The integration tests ran against real PostgreSQL; the close worker test used the real closer and a real `business_days` row.

---

## H. Git development history

| Milestone | Branch | Commit | Files | Merged to `main` |
|---|---|---|---|---|
| Initial project documents | `main` | `f549777 Initial setup` | `PROJECT.md`, `STACK.md`, `CONVENTIONS.md`, `DECISIONS.md`, `TODO.md` | Yes (initial commit) |
| T001 ignore policy and implementation log | `chore/project-setup` | `c39f42b Add ignore rules and implementation log` | `.gitignore`, `IMPLEMENTATION_LOG.md` | **No** — awaiting privacy fix and review |
| T001 status and blocker record | `chore/project-setup` | `aab9313 Record T001 status and privacy blocker` | `TODO.md`, `IMPLEMENTATION_LOG.md` | **No** — awaiting human review |
| T002 Node/npm pin | `chore/project-setup` | `Pin Node 24 and initialise npm` (see `git log --oneline -4`) | `.nvmrc`, `package.json`, `package-lock.json` | **No** — awaiting human review |
| T001/T002 verification records | `chore/project-setup` | `9e1e20d Record T001 and T002 verification` | `TODO.md`, `IMPLEMENTATION_LOG.md` | **No** — awaiting human review |
| T003 strict TypeScript | `chore/strict-typescript` | `Configure strict TypeScript` (see `git log --oneline -3` on the branch) | `tsconfig.json`, `src/shared/service-info.ts`, `package.json`, `package-lock.json` | **No** — awaiting human review and the T001/T002 merge |
| T003 verification records | `chore/strict-typescript` | `097803c Record T003 verification` | `TODO.md`, `IMPLEMENTATION_LOG.md` | **No** — awaiting human review |
| T004 formatting and linting | `chore/strict-typescript` | `0799a58 Add formatting and linting` (single commit carrying code, configs and records per the owner's request to limit commit count) | `eslint.config.js`, `.prettierrc.json`, `.prettierignore`, `.gitattributes`, `package.json`, `package-lock.json`, `TODO.md`, `IMPLEMENTATION_LOG.md` | **No** — awaiting human review |
| T005 unit testing | `chore/strict-typescript` | `Add Vitest unit testing` (single commit) | `src/shared/service-info.test.ts`, `tsconfig.build.json`, `package.json`, `package-lock.json`, `TODO.md`, `IMPLEMENTATION_LOG.md` | **No** — awaiting human review |
| Redundant branch removed | — | — | remote and local `chore/project-setup` deleted after confirming `chore/strict-typescript` contains its commits | — |
| T006 source skeleton | `chore/strict-typescript` | `b60cc69 Add source directory skeleton` | `src/README.md`, `src/{api,bootstrap,modules,workers}/README.md`, `migrations/README.md`, `TODO.md`, `IMPLEMENTATION_LOG.md` | **No** — awaiting human review |
| T007 environment validation | `chore/strict-typescript` | `f139489 Add environment configuration validation` | `src/bootstrap/config/app-config.ts`, `app-config.test.ts`, `.env.example`, `package.json`, `package-lock.json`, `TODO.md`, `IMPLEMENTATION_LOG.md` | **No** — awaiting human review |
| T008 structured logging | `chore/strict-typescript` | `Add structured application logging` (single commit) | `src/shared/logging/{log-levels.ts,logger.ts,logger.test.ts}`, `src/bootstrap/config/app-config.ts`, `package.json`, `package-lock.json`, `TODO.md`, `IMPLEMENTATION_LOG.md` | **No** — awaiting human review |
| T009 PostgreSQL service, pool and migration runner | `chore/strict-typescript` | `Add PostgreSQL service and migration runner` (single commit, `b2c2ac8`) | `compose.yaml`, `src/shared/db/{database.ts,migrations.ts}` plus their tests, `src/bootstrap/{database.ts,migrate.ts,database.test.ts}`, `src/bootstrap/config/app-config.ts` and test, `.env.example`, `package.json`, `package-lock.json`, `migrations/README.md`, `src/README.md`, `TODO.md`, `IMPLEMENTATION_LOG.md` | **No** — awaiting human review |
| T012 gift-card and loyalty schema | `chore/strict-typescript` | `Add gift-card and loyalty schema` (single commit) | `migrations/20261204140000_create_giftcard_loyalty_schema.sql`, `src/shared/db/giftcard-loyalty-schema.integration.test.ts`, `src/shared/db/financial-schema.integration.test.ts`, `migrations/README.md`, `TODO.md`, `IMPLEMENTATION_LOG.md` | **No** — awaiting human review |
| T011 financial, sales and projection schema | `chore/strict-typescript` | `Add financial sales and projection schema` (single commit, `34a3ec5`) | `migrations/20261204130000_create_financial_sales_projection_schema.sql`, `src/shared/db/financial-schema.integration.test.ts`, `migrations/README.md`, `TODO.md`, `IMPLEMENTATION_LOG.md` | **No** — awaiting human review |
| T010 core event-storage schema | `chore/strict-typescript` | `Add core POS event-storage schema` (single commit, `54808a6`) | `migrations/20261204120000_create_core_event_storage.sql`, `src/shared/db/schema.integration.test.ts`, `src/shared/db/testing/scratch-database.ts`, `src/shared/db/database.integration.test.ts`, `tsconfig.build.json`, `src/README.md`, `migrations/README.md`, `TODO.md`, `IMPLEMENTATION_LOG.md` | **No** — awaiting human review |
| T013 shared domain primitives | `chore/strict-typescript` | `Add shared domain primitives and contracts` (single commit) | `src/shared/money/*`, `src/shared/hashing/*`, `src/shared/events/*`, `src/shared/time/*`, `src/shared/errors/*`, `src/api/error-response.ts` and their tests, `package.json`, `package-lock.json`, `TODO.md`, `IMPLEMENTATION_LOG.md` | **No** — awaiting human review |
| T014 simulator local store | `chore/strict-typescript` | `Add simulator terminal-local store` (single commit) | `src/modules/simulator/**`, `src/README.md`, `package.json`, `package-lock.json`, `TODO.md`, `IMPLEMENTATION_LOG.md` | **No** — awaiting human review |
| T015 offline batch upload | `chore/strict-typescript` | `Add simulator offline batch upload` (single commit, also carries the T014 tightening) | `src/modules/simulator/{application,domain}/**`, `src/modules/simulator/infrastructure/{local-event-store.ts,local-event-store.test.ts,local-migrations.ts,local-outbox-repository.ts}`, `src/modules/simulator/README.md`, `TODO.md`, `IMPLEMENTATION_LOG.md` | **No** — awaiting human review |
| T016 Fastify API and authentication | `chore/strict-typescript` | `Add Fastify API and terminal authentication` (single commit) | `src/api/{app.ts,app.test.ts,terminal-auth.ts,terminal-auth.test.ts,terminal-authenticator.ts,terminal-authenticator.integration.test.ts}`, `src/bootstrap/api.ts`, `src/main.ts`, `Dockerfile`, `.dockerignore`, `compose.yaml`, `package.json`, `package-lock.json`, `TODO.md`, `IMPLEMENTATION_LOG.md` | **No** — awaiting human review |
| T017 idempotent batch ingestion | `chore/strict-typescript` | `Add idempotent batch ingestion API` (single commit) | `src/modules/ingestion/**`, `src/api/{ingestion-routes.ts,ingestion-routes.test.ts,app.ts,app.test.ts,terminal-auth.test.ts}`, `src/bootstrap/api.ts`, `src/README.md`, `TODO.md`, `IMPLEMENTATION_LOG.md` | **No** — awaiting human review |
| T018 batch worker lifecycle | `chore/strict-typescript` | `Add database-backed batch worker` (single commit) | `src/workers/batch/**`, `src/bootstrap/worker.ts`, `src/README.md`, `TODO.md`, `IMPLEMENTATION_LOG.md` | **No** — awaiting human review |
| T019 sale processing and postings | `chore/strict-typescript` | `Add sale processing and store-day postings` (single commit) | `src/modules/sales/**`, `src/harness/verification/**`, `migrations/20261204150000_*`, `src/main.ts`, `src/README.md`, `TODO.md`, `IMPLEMENTATION_LOG.md` | **No** — awaiting human review |
| T020 return/void corrections | `chore/strict-typescript` | `Add return and void corrections` (single commit) | `src/modules/sales/**`, `migrations/20261204160000_*`, `src/README.md`, `TODO.md`, `IMPLEMENTATION_LOG.md` | Yes — via PR #1 (`3d45e33`) |
| T021 business-day close and late adjustments | `feature/business-day-close` | `Add business day closing` (single commit, see `git log --oneline -1`) | `src/modules/business-days/**`, `src/modules/stores/infrastructure/store-clock.ts`, `src/shared/time/business-day.ts`, `src/modules/sales/infrastructure/{sales-ledger.ts,sales-batch-processor.ts}`, `src/bootstrap/{day-close.ts,database.ts}`, `src/main.ts`, `migrations/20261204170000_*`, `src/README.md`, `TODO.md`, `IMPLEMENTATION_LOG.md` | **No** — awaiting human review |

Push status: `chore/project-setup` and `chore/strict-typescript` were pushed after the owner made the repository private; `chore/strict-typescript` was merged to `main` through PR #1 at `3d45e33` with the owner's approval. `feature/business-day-close` was created from that commit and its T021 commit is pushed to the same branch. No force-push was used.

`main` now contains T001–T020. T021 is **not** merged; it awaits the owner's review and explicit merge approval. No merge into `main` occurs without it.

---

## I. Known limitations and technical debt

### I.1 Blocking issues

1. **Assessment deadline unconfirmed.** The candidate guidelines state a 2026-11-28 deadline while the working date is 2026-12-04 (`TODO.md` blocker, `PROJECT.md` §10). This is a human decision; it does not block implementation but affects planning.

**Resolved risk (owner-assessed):** the GitHub repository was public until 2026-12-04, so the project documents were readable without authentication during that window. The owner has since made it private. No secret or credential was ever committed (verified by scan). Whether that window needs to be raised with Aptos is the owner's decision, not an engineering fix.

### I.2 Intentional scope decisions (from locked ADRs, not defects)

- No Kafka/Redis, no ORM, no microservices, no general ledger, no tax/tender engine (ADR-011, ADR-013, ADR-018).
- Gift-card `$25` interpreted as a per-card aggregate offline overdraft budget plus a per-lease cap of `$25` in the worked example (ADR-015); documented assumption, awaiting any Aptos clarification.
- UI is optional and must not delay correctness (ADR-020).

### I.3 Technical debt and gaps

| Item | Kind | Note |
|---|---|---|
| Integration tests need a running PostgreSQL | Expected | They skip loudly when it is absent; `docker compose up -d postgres` is a prerequisite for a full local run |
| Store-day totals exist only in the database | Expected | The read API (`/daily-totals`) arrives with T022; tests read the table directly |
| A void after a partial return is quarantined | Expected | No residual-reversal policy is agreed; the event is visible in `v_operational_exceptions` |
| Parked dependencies resolve only when the sale posts | Expected | A sale that fails permanently leaves its dependants visible in the view; T026-owned operator tooling does not exist yet |
| One projection generation, created on demand | Expected | Rebuild, shadow generations and snapshots are T027/T028 |
| No admin close endpoint and no Compose service for the closer | Expected | `day-close` is a process role (`node dist/main.js day-close`); `STACK.md` §6.12's internal endpoint and the Compose service arrive with T032 |
| A business day exists only once something needs it | Expected | `business_days` rows are created by the first posting or an explicit close, so the scheduler cannot close a day with no activity at all |
| A close drains the store backlog before sealing (ADR-022) | LOCKED after review | The drain runs through the batch worker in its own transactions, waits for in-flight claims, and the seal refuses an undrained day; a backlog beyond the drain bound, or a lock timeout, makes the close fail retryably instead of sealing |
| `store_day_totals` is not reconciled against postings at close | Expected | The close record is computed from `financial_postings`, and the equality of projection and postings is proven for scenarios in tests; the general rebuild check is T027 |

| Migration history table is created by the runner, not by a SQL file | Intentional | A fresh database must be migratable without a bootstrap special case; the table is documented in Section D |
| No currency-exponent map yet | Intentional | Every amount stays in minor units, so no major-unit conversion exists that could use the wrong exponent; a display layer must add the metadata map (`PROJECT.md` §7.1) before formatting |
| No runnable `pos-simulator` process, concrete HTTP transport or Compose service yet | Expected | The uploader depends on an injected transport; T017 provides the ingestion API, and T032 starts the process |
| Batch acceptance has no rate limiting | Gaps | A terminal can submit bounded batches as fast as it likes; `RATE_LIMITED` exists but is unused until a limiter is added |
| No `vitest.config.ts` | Intentional | Defaults suffice for unit tests; a config is added when integration setup files or timeouts are needed |
| Lint runs are type-aware and therefore slower | Accepted cost | Chosen because `no-floating-promises` protects the transactional code paths |
| `dist/` may hold stale files after a failed build | Low risk | `noEmitOnError` blocks new emission, and `dist/` is ignored by Git; the Docker/CI build starts from a clean tree (T032) |
| `reports/` ignored wholesale | Design choice | The acceptance report belongs in a tracked path such as `docs/`; T032 must respect that |
| No CI pipeline | Gap | Manual checks only; no CI task exists in `TODO.md` |
| No CI pipeline | Gap | Manual checks only; not yet in `TODO.md` |
| Public repository history contains the project documents | Risk | Even after switching to private, treat the earlier public exposure as a privacy event to be assessed by the owner |

---

## J. Current execution instructions

Only verified commands are listed. The API role and the health endpoints run; every other product process is still missing.

### J.1 Verified environment (checked on the development machine, 2026-12-04)

| Tool | Verified output | Command |
|---|---|---|
| Node.js | `v24.19.0` | `node --version` |
| npm | `12.0.2` | `npm --version` |
| Docker | `29.7.2` | `docker --version` |
| Git | repository initialised, remote = `origin` | `git remote -v` |

`STACK.md` requires Node 24. `.nvmrc` pins `24`; `package.json` declares `engines.node ">=24.0.0 <25.0.0"` and `packageManager "npm@12.0.2"`; the installed runtime `v24.19.0` satisfies them. npm emits warnings about machine-level npmrc keys (`python`, `msvs_version`) that belong to the developer's global npm config, not this project.

### J.2 Repository commands (verified)

```bash
# current branch and working tree
git branch --show-current
git status --short

# confirm an ignore rule and the responsible line
git check-ignore -v --no-index .env
git check-ignore -v --no-index .env.example

# tracked file inventory
git ls-files

# regenerate the lockfile from package.json without installing packages
npm install --package-lock-only --no-audit --no-fund

# install exactly what the committed lockfile specifies (used by Docker/CI)
npm ci --no-audit --no-fund

# strict type check without writing output
npm run typecheck

# compile to dist/ (ESM, declarations, source maps)
npm run build

# static analysis (type-aware for *.ts)
npm run lint

# formatting: rewrite, or verify without writing
npm run format
npm run format:check

# start (or restart) the development PostgreSQL and wait for its health check
docker compose up -d postgres
docker compose ps

# apply pending migrations (exit 1 on failure); needs DATABASE_URL and the two secrets
npm run db:migrate

# start the API locally on http://127.0.0.1:3001 (after `npm run build`; loads .env if present)
npm run api

# health checks: liveness needs nothing, readiness needs PostgreSQL
curl -s http://127.0.0.1:3001/health/live
curl -s http://127.0.0.1:3001/health/ready

# submit a batch (a registered terminal token and store are required first)
curl -s -X POST http://127.0.0.1:3001/api/v1/pos/events/batch \
  -H 'authorization: Bearer <terminal-token>' -H 'content-type: application/json' \
  --data-binary @batch.json
curl -s -H 'authorization: Bearer <terminal-token>' \
  http://127.0.0.1:3001/api/v1/pos/batches/<batch-id>

# build, start, inspect and stop the API container
docker compose build api
docker compose up -d api
docker compose logs api
docker compose stop api

# inspect the database without a local psql client
docker compose exec postgres psql -U aptos -d aptos_p2 -c '\dt'

# tests: single headless run, watch mode, coverage report
npm test
npm run test:watch
npm run test:coverage

# verify an environment against the config contract (after npm run build)
node --env-file=.env.example -e "import('./dist/bootstrap/config/app-config.js').then(m => console.log(JSON.stringify(m.loadConfig().apiPort)))"
```

Migrations need `DATABASE_URL`, `TERMINAL_TOKEN_SECRET` and `LEASE_HMAC_SECRET`. Either copy `.env.example` to `.env` (git-ignored; `db:migrate` loads it with Node's `--env-file-if-exists`) or export them for the shell.

### J.3 Not yet available

Seeding, the POS simulator process, the full harness, the totals API, projection rebuild and reporting do not exist. The API and the sale/return/void worker start as described above. Do not document or guess their commands until they are implemented and actually executed.

---

## K. Concept reference (definitions used throughout this project)

These terms are used in the project documents and above; they are defined here once so every later record can reference the concept precisely.

- **Idempotency** — repeating an operation with the same identity produces no additional effect. Here the identity is the terminal-generated `event_id` plus a canonical payload hash, enforced by database uniqueness; HTTP delivery is only at-least-once.
- **Exactly-once effects vs exactly-once delivery** — the network may deliver a batch more than once, but each accepted event must produce at most one committed domain effect (ADR-006).
- **Canonical hashing** — hashing a deterministic serialization (stable key order) so that the same logical payload always yields the same SHA-256, and different content yields a different one. Detects payload conflicts and proves rebuild determinism.
- **Transaction boundary** — the set of database writes that commit or roll back together. Batch acceptance and batch processing each have one; readers never observe a partial batch (ADR-014).
- **Row locking (`SELECT ... FOR UPDATE`)** — serializes state transitions on one aggregate (card, sale, business-day row) across API replicas and workers. `SKIP LOCKED` is used only to claim independent jobs.
- **Immutable fact / append-only ledger** — accepted events, financial postings, gift-card ledger entries, and loyalty operations are never updated or deleted; corrections are new compensating records (ADR-005, ADR-011).
- **CQRS / read model** — writes append facts; reports read disposable projections (`store_day_totals`) that are derived from those facts and can be rebuilt (ADR-017).
- **Projection generation / shadow rebuild** — a rebuild writes into a new generation, is validated by hash, then the active generation pointer is switched atomically so queries see either the old complete result or the new complete one.
- **Escrow / lease** — offline terminals receive a bounded, signed spending authority. Central state keeps the sum of authorized, unclosed leases `R` inside `max(balance,0) + L`, so aggregate offline spend is provably bounded even when stores cannot talk to each other (ADR-015).
- **PN-counter (CRDT)** — per-replica monotonic earned/burned components merged by component-wise maximum. Merge is commutative, associative, and idempotent, so balances converge regardless of upload order; negative results are explicit loyalty debt (ADR-016).
- **Business day** — the store-local half-open interval `[02:00 D, 02:00 D+1)`; exactly 02:00 starts the new day. Occurrence day and posting day are distinct (ADR-009, ADR-010).

---

## Document change history

| Date | Change |
|---|---|
| 2026-12-04 | Created. Recorded T001 ignore policy, verification results, the public-repository blocker, and the planned (not implemented) architecture for reference. |
| 2026-12-04 | T001 privacy blocker resolved by the owner (repository private, `404` on unauthenticated API) and T001 accepted. Added the T002 record (Node 24 / npm pin, manifest, lockfile), its verification table, updated status, debt and execution instructions. |
| 2026-12-04 | T003 completed: added the strict compiler contract, ESM decision, first source module, and the T003 record with probe-based evidence that `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes` are enforced. |
| 2026-12-04 | T004 completed: added the Prettier and flat, type-aware ESLint contract, LF normalisation, the `format`/`format:check`/`lint` scripts, and the T004 record with probe-based evidence that `no-explicit-any` and `no-floating-promises` fire. |
| 2026-12-04 | T005 completed: added Vitest with `test`/`test:watch`/`test:coverage`, a colocated first unit test, `tsconfig.build.json` to keep tests out of `dist/`, and the T005 record with headless and coverage evidence. |
| 2026-12-04 | T006 completed: created the layer directories with boundary documentation (`src/README.md`, layer READMEs, `migrations/README.md`), deliberately without empty per-module placeholder trees, and recorded the directory policy. |
| 2026-12-04 | T007 completed: added the Zod environment contract with camelCase frozen `AppConfig`, fail-fast `ConfigurationError`, `.env.example`, 12 unit tests, and the T007 record with fail-fast and example-file evidence. |
| 2026-12-04 | T008 completed: added the shared Pino logger with JSON output, request/correlation child loggers, path-based redaction, 9 tests, and the T008 record including the typecheck-only defect that tests could not catch. |
| 2026-12-04 | T009 completed: added the PostgreSQL 18.7 Compose service, the bounded pool with transactions/health/idempotent shutdown, the timestamped SQL runner with `schema_migrations`, an advisory lock and checksum immutability, the migration CLI, 21 new tests (8 against real PostgreSQL), and the T009 record with container, durability and CLI evidence. |
| 2026-12-04 | T010 completed: added the core POS event-storage migration (stores, terminals, batches, immutable events, processing state, dependencies, indexes), the shared scratch-database harness, 12 schema constraint tests, and replaced the log's stale "no database" section with the implemented schema inventory and enforcement map. |
| 2026-12-04 | T011 completed: added the financial, sales and projection migration (10 tables, bigint money, posting identity and per-store sequence rules), 14 constraint tests, the updated schema/invariant documentation, and corrected the false `attempts >= 0` claim in the T010 schema table. |
| 2026-12-04 | T012 completed: added the gift-card and loyalty migration (7 tables, signed balances, positive leases, event-keyed redemptions and ledger effects, per-replica components), 10 constraint tests, and fixed the stale task IDs in Section E.2 and Section I.3. |
| 2026-12-04 | T013 completed: added `Money`, canonical JSON/SHA-256, six versioned event schemas with refinements and payload hashing, the DST-safe business-day calendar, the 16 typed error codes and the HTTP error mapping; 54 tests, including the two production defects the tests found (BigInt in a refinement, DST window end). Corrected the stale status banner, Section A.1 and the outdated "no tests" claim in G.1. |
| 2026-12-04 | T014 completed: added the simulator's terminal-local SQLite store (four versioned migrations, WAL/foreign-key/FULL-sync settings, a newer-schema guard, and the atomic local transaction + sequence + outbox write with retry identity); 9 tests. Fixed a real handle leak on a refused migration and an offset-sensitive lease check. Documented the local schema and its invariants in D.10, and recorded that the shared layer now has concrete primitives in `src/README.md`. |
| 2026-12-04 | T014 tightened and T015 completed: a retry from another terminal or store is now rejected, and the lease expiry check rejects malformed timestamps that made `julianday` NULL. Added the offline uploader: online/offline mode, a batch identity and canonical payload hash persisted before the first send, event/byte bounds, bounded jittered backoff, and acknowledgement only after the transport confirmed durable acceptance; 12 new tests. Documented C.15, G.17 and the uploader contracts, and amended the D.10 lease row. |
| 2026-12-04 | T020 completed: added return and void corrections — compensating `RETURN` and `VOID_REVERSAL` postings, per-line and aggregate over-return caps, a second-void rejection, quarantine for a void after a partial return, dependency parking and deterministic resolution when the sale posts, the `v_operational_exceptions` view, and shared ledger helpers; 15 tests. Documented C.20, G.22 and the two expected policy gaps. |
| 2026-12-04 | T019 completed: added sale processing — stored-payload validation, idempotent aggregates and lines, immutable `SALE` postings with a committed per-store sequence, the on-demand active `STORE_DAY_TOTALS` generation and its upsert, a database trigger forbidding posting edits, the selectable worker role, and an independent totals oracle; 15 tests plus an end-to-end worker run. Documented C.19, G.21 and the remaining read API gap. |
| 2026-12-04 | T018 completed: added the batch worker — `SKIP LOCKED` claiming, transaction-scoped processing, derived completion status, separate failure recording with an attempt bound and permanent failures, bounded poll loops, stop-and-drain shutdown, and a composition root with signal handling; 9 real-PostgreSQL tests. Documented C.18, G.20 and the remaining gap (T019 processor). |
| 2026-12-04 | T017 completed: added the ingestion module and its three routes — validation before persistence, canonical server-side payload hash, atomic batch/event/state insertion, retry and conflict identity rules, store-scoped status and inspection — with 29 tests and an end-to-end HTTP verification against a throw-away database. Documented C.17, E.1, G.19 and the run commands. |
| 2026-12-04 | T016 completed: added the Fastify app with request IDs, liveness/readiness and one error mapping; bearer authentication against `terminals.token_hash` with active-terminal/store checks and a path-store match; the `api` role entry point and graceful shutdown; and the Compose API image. 17 new tests. Fixed a Fastify 5 hook hang, an image build failure caused by native addon compilation, and two type/lint mismatches. Documented C.16, E.1, G.18 and the run commands. |
