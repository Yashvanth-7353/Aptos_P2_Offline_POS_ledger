# TODO.md — Small, Verifiable Implementation Tasks

> **How to use this file:** Work from top to bottom unless the human assigns a specific task. Each unchecked item is one focused deliverable. Do not combine multiple tasks into one large change. Before editing, read the relevant sections of `PROJECT.md`, `STACK.md`, `CONVENTIONS.md`, and `DECISIONS.md`. After completing a task, run its acceptance checks, update this file, and summarize the diff. Do not mark a task `[x]` without evidence.
>
> **Status legend:** `[ ]` not started · `[x]` verified complete · `[!]` blocked/needs human decision.

## Phase 0 — Repository and developer tooling

- [x] **T001 — Create the project repository and protect assessment privacy.** Create the project directory and private Git repository. Add `.gitignore` for `.env`, local SQLite files, database volumes, logs, `dist`, coverage, and generated artifacts. Do not publish the problem statement or solution publicly. **Done when:** repository is private; `git status` shows no secrets or generated files; `.gitignore` is committed.
  - **Evidence (2026-12-04, branch `chore/project-setup`, commit `c39f42b`):** `.gitignore` committed; `git check-ignore -v --no-index` matched all 15 representative paths (`.env`, `.env.local`, `dist/`, `coverage/`, `node_modules/`, `logs/`, `pos-simulator/data/*.sqlite`, `*.db`, `harness/output/`, `reports/`, `tmp/`, `.freebuff/project-id`, `*.tsbuildinfo`, `npm-debug.log`) while `.env.example` stays tracked; `git status` shows no secrets or generated files; tracked set is the project documents plus `.gitignore` and `IMPLEMENTATION_LOG.md`.
  - **Privacy verified:** first check returned `"private": false`, `"visibility": "public"`; after the owner changed visibility, the unauthenticated GitHub API returns `404` (expected for a private repository). Branch pushed to `origin/chore/project-setup`; not merged into `main`.
- [x] **T002 — Pin the Node.js runtime and package manager.** Add `.nvmrc` with Node 24 and initialize npm. **Done when:** `node --version` is Node 24.x and `package-lock.json` is committed.
  - **Evidence (2026-12-04, branch `chore/project-setup`):** `.nvmrc` contains `24`; `node --version` -> `v24.19.0` (Node 24.x); `package.json` declares `"engines": { "node": ">=24.0.0 <25.0.0" }` and `"packageManager": "npm@12.0.2"`; `npm install --package-lock-only --no-audit --no-fund` generated `package-lock.json` (lockfileVersion 3, zero dependencies, `up to date in 15s`); `npm ci --no-audit --no-fund` exited 0 (`up to date in 574ms`), proving the committed lockfile is installable; no `node_modules` is committed.
- [x] **T003 — Configure strict TypeScript.** Add `tsconfig.json` with strict type checking, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` where compatible, and explicit build output. **Done when:** a clean sample source file compiles and no strict options are disabled.
  - **Evidence (2026-12-04, branch `chore/strict-typescript`):** `tsconfig.json` enables `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `noImplicitReturns`, `noFallthroughCasesInSwitch`, with `rootDir: src` -> `outDir: dist`, declarations and source maps; no strict flag is disabled. TypeScript 5.9.3 and `@types/node` 24.19.4 pinned exactly. `npm run typecheck` exits 0 on `src/shared/service-info.ts`; a temporary probe inside `src/` failed with `TS2322` (`number | undefined` from `noUncheckedIndexedAccess`) and `TS2375` (`exactOptionalPropertyTypes`), exit 2, then typecheck returned to 0 after removal; `npm run build` exited 0 and emitted `dist/shared/service-info.{js,d.ts,d.ts.map,js.map}`; the emitted file loaded at runtime (`runtime loaded: aptos-p2-pos-ledger`), confirming ESM output. `dist/` and `node_modules/` stay ignored.
- [x] **T004 — Configure formatting and linting.** Add Prettier, ESLint, TypeScript ESLint, and scripts `format`, `format:check`, `lint`. **Done when:** all current source/config files pass formatting and lint checks.
  - **Evidence (2026-12-04, branch `chore/strict-typescript`):** flat `eslint.config.js` with `@eslint/js`, `typescript-eslint` `recommendedTypeChecked` (type-aware via `projectService`), `eslint-config-prettier` last; `.prettierrc.json` (single quotes, trailing commas, print width 100, LF) plus `.prettierignore` (dist, node_modules, coverage, `package-lock.json`, `*.md`); `.gitattributes` normalises LF so `endOfLine: lf` holds on Windows. Versions pinned exactly: eslint 10.16.0, `@eslint/js` 10.0.1, typescript-eslint 8.74.0, prettier 3.10.2, eslint-config-prettier 10.1.9. `npm run lint` exit 0, `npm run format:check` exit 0 (`All matched files use Prettier code style!`), `npm run typecheck` and `npm run build` still exit 0. A temporary probe failed with `@typescript-eslint/no-explicit-any` and `@typescript-eslint/no-floating-promises` (exit 1), proving type-aware rules are active; after removal lint returned to 0.
- [x] **T005 — Configure unit testing.** Add Vitest and scripts `test`, `test:watch`, and `test:coverage`. **Done when:** one sample unit test passes and test discovery works in CI/headless mode.
  - **Evidence (2026-12-04, branch `chore/strict-typescript`):** vitest 5.1.2 and `@vitest/coverage-v8` 5.1.2 pinned exactly; scripts `test` = `vitest run`, `test:watch` = `vitest`, `test:coverage` = `vitest run --coverage`. `CI=true npm test` -> `Test Files 1 passed (1)`, `Tests 2 passed (2)`, exit 0 (headless, no watch). `npm run test:coverage` exit 0 with 100% statements/branches/functions/lines on `src/shared/service-info.ts`. Sample test `src/shared/service-info.test.ts` asserts the exact service label and its slug shape. `tsconfig.build.json` excludes `src/**/*.test.ts` so `dist/` contains only `service-info.{js,d.ts,js.map,d.ts.map}` while `npm run typecheck` still covers the test file. `npm run lint` and `npm run format:check` remain exit 0; `coverage/` stays ignored. `test:watch` was not executed because an interactive watcher never exits; only the headless variants were run.
- [x] **T006 — Create the agreed source directory skeleton.** Create only the directories in `STACK.md` that are needed initially; add short README/index files only where necessary. **Done when:** the directory layout matches the documented layer boundaries and no placeholder folders are added without a purpose.
  - **Evidence (2026-12-04, branch `chore/strict-typescript`):** `src/README.md` documents the layer map and dependency-direction table; `src/bootstrap/`, `src/api/`, `src/workers/`, `src/modules/` each contain a short boundary README; `migrations/README.md` fixes naming and immutability before the runner exists. `find src migrations -type d` shows only `src`, `src/api`, `src/bootstrap`, `src/modules`, `src/shared`, `src/workers`, `migrations`, and every directory holds real content (no `.gitkeep`, no empty per-module trees). `npm test` (2 passing), `npm run lint`, `npm run format:check` and `npm run typecheck` all exit 0. Deferred intentionally: 13 module trees (created with their first implementation), `pos-simulator/` and `harness/` (Phases 3 and 11), `tests/` (tests are colocated by convention).
- [x] **T007 — Add environment configuration validation.** Create a Zod schema for required environment variables (database URL, API ports, terminal token secret, lease HMAC secret, log level, batch limits). **Done when:** startup fails fast with a clear message for invalid/missing required config and `.env.example` has safe local values only.
  - **Evidence (2026-12-04, branch `chore/strict-typescript`):** `src/bootstrap/config/app-config.ts` defines a Zod 4.6.7 schema (`NODE_ENV`, `LOG_LEVEL`, `DATABASE_URL` postgres-only, `API_HOST`, `API_PORT`, `TERMINAL_TOKEN_SECRET` and `LEASE_HMAC_SECRET` minimum 32 chars, `BATCH_MAX_EVENTS` 1..5000 default 500, `BATCH_MAX_BYTES` 1024..10485760 default 1048576), maps it to a frozen camelCase `AppConfig`, and throws `ConfigurationError` listing every problem by variable name only. 12 new tests (14 total) pass: `npm test` -> `Tests 14 passed (14)`. Built loader with an empty environment printed a `ConfigurationError` naming `DATABASE_URL`, `TERMINAL_TOKEN_SECRET`, `LEASE_HMAC_SECRET` and no values. `node --env-file=.env.example` parsed successfully, so the example stays schema-valid. `npm run typecheck`, `lint`, `format:check` and `build` all exit 0.
- [x] **T008 — Add structured application logging.** Configure Pino with request/correlation IDs and redaction rules. **Done when:** logs are structured JSON and tests prove bearer tokens/lease tokens are redacted.
  - **Evidence (2026-12-04, branch `chore/strict-typescript`):** `src/shared/logging/logger.ts` creates Pino 10.4.0 loggers with base fields `service`/`env` and ISO time, path redaction (`authorization`, `cookie`, `password`, `secret`, `token`, `leaseToken`, `terminalToken`, `req.headers.authorization`, `req.headers.cookie`, `req.headers["x-terminal-token"]`, plus one-level wildcards), `createRequestLogger` binding `requestId`/`correlationId`/`terminalId`/`storeId`/`batchId`, and `newRequestId()` UUIDs; `log-levels.ts` is the single level vocabulary now used by the environment schema. `npm test` -> `Test Files 3 passed (3)`, `Tests 23 passed (23)` including 9 new tests covering JSON shape, level filtering, header/lease-token redaction, context binding and UUID ids. Built logger printed `{"level":30,...,"token":"[REDACTED]","lease":{"leaseToken":"[REDACTED]"},"msg":"batch accepted"}`. `npm run typecheck` initially failed with `TS2304 Cannot find name 'LogLevel'` (Vitest does not typecheck); fixed, then `typecheck`, `lint`, `format:check`, `build` all exit 0.

## Phase 1 — Docker and database foundation

- [ ] **T009 — Add PostgreSQL Docker service.** Add PostgreSQL 18.x to Compose with named data volume, health check, and local credentials from environment. **Done when:** `docker compose up postgres` reaches healthy state and data persists across container restart.
- [ ] **T010 — Implement the database connection pool.** Add one shared `pg.Pool` per process with bounded max connections, timeouts, and graceful close. **Done when:** health check can acquire/release a connection and the pool is not created per request.
- [ ] **T011 — Implement SQL migration runner.** Add a migration tracking table and a runner that applies timestamped SQL migrations exactly once. **Done when:** migration command is repeatable and reports already-applied migrations without reapplying them.
- [ ] **T012 — Create stores and terminals migration.** Add `stores` and `terminals` tables with keys, timezone, cutoff, currency, credential hash, and constraints. **Done when:** migration applies and integration tests verify foreign keys and required fields.
- [ ] **T013 — Create batch and POS event tables.** Add `ingestion_batches`, `pos_events`, event identity constraints, and core indexes. **Done when:** duplicate event ID and terminal sequence conflicts are rejected by PostgreSQL.
- [ ] **T014 — Create processing-state and dependency tables.** Add `event_processing_state` and `event_dependencies` with allowed states, primary/foreign keys, and lookup indexes. **Done when:** a processing state cannot exist without its source event and duplicate dependency rows are prevented.
- [ ] **T015 — Create sales aggregate tables.** Add sale and sale-line state tables with quantity/amount checks and uniqueness rules. **Done when:** database rejects returned quantity/amount greater than sold quantity/amount.
- [ ] **T016 — Create financial postings and business-day tables.** Add immutable financial posting facts, business-day state, and close records. **Done when:** migrations support source event links, original/posting days, and one close record per store/day.
- [ ] **T017 — Create projection generation and totals tables.** Add projection generation pointer, store-day totals, per-store sequence offsets, and snapshot tables. **Done when:** a totals row is unique by generation/store/day/currency and a partition offset can be incremented transactionally.
- [ ] **T018 — Create gift-card schema.** Add card, lease, redemption, and immutable card-ledger tables with checks and indexes. **Done when:** non-positive lease amounts and invalid statuses are rejected.
- [ ] **T019 — Create loyalty schema.** Add loyalty operation and per-replica component/balance tables. **Done when:** primary keys enforce one component per customer/replica and operations have unique source event IDs.
- [ ] **T020 — Add deterministic development seed data.** Seed one store, two terminals, sample gift cards, and initial loyalty balances using an idempotent script. **Done when:** running seed twice produces the same state without duplicates.

## Phase 2 — Shared domain primitives

- [ ] **T021 — Implement the Money value object.** Support construction from validated integer minor-unit strings, currency-safe add/subtract/compare, and decimal-string serialization. **Done when:** tests prove no floating-point arithmetic, cross-currency addition fails, and bigint values round-trip exactly.
- [ ] **T022 — Implement canonical JSON hashing.** Add canonical serialization and SHA-256 helper for event envelopes and payloads. **Done when:** objects with different key insertion order produce the same hash and changed values produce a different hash.
- [ ] **T023 — Implement event envelope types and schemas.** Define discriminated TypeScript/Zod schemas for all six event types, including metadata and version. **Done when:** valid samples parse, missing required fields fail, and unknown event types are rejected.
- [ ] **T024 — Implement the business-day calendar service.** Map UTC instants to store-local business days using IANA timezone and 02:00 half-open cutoff. **Done when:** tests cover 01:59:59, exactly 02:00, 02:00:01, another timezone, and a DST transition.
- [ ] **T025 — Implement stable typed application errors.** Define domain/application errors and public error codes. **Done when:** API layer can map validation, conflict, business-rule, not-found, and infrastructure errors without leaking stack/SQL text.

## Phase 3 — POS terminal simulator and durable outbox

- [ ] **T026 — Create the SQLite terminal database migration.** Add local transaction, event outbox, terminal sequence, and lease tables. **Done when:** database file persists and schema creation is repeatable.
- [ ] **T027 — Implement atomic local transaction plus outbox write.** Save a local transaction and its immutable event in the same SQLite transaction. **Done when:** forced failure before commit leaves neither row; successful commit leaves both rows.
- [ ] **T028 — Implement stable terminal event IDs and sequence numbers.** Generate an event ID once and increment sequence transactionally. **Done when:** process restart does not reuse IDs/sequences and a retry preserves the original ID/payload.
- [ ] **T029 — Implement offline/online mode in the POS simulator.** Allow the simulator to keep recording events while network upload is disabled. **Done when:** offline events remain in SQLite after process restart.
- [ ] **T030 — Implement batch creation from the local outbox.** Select a bounded group of unacknowledged events and create a stable batch ID/payload hash. **Done when:** retries of the same batch reuse the same batch ID and same event IDs.
- [ ] **T031 — Implement upload retry and durable acknowledgement handling.** Upload batches with backoff; only mark local outbox rows acknowledged after central durable acceptance. **Done when:** simulated lost response causes a retry without changing IDs or creating another local transaction.

## Phase 4 — Central API and idempotent ingestion

- [ ] **T032 — Create the Fastify bootstrap and health routes.** Start the API with validated config, database pool, request IDs, `/health/live`, and `/health/ready`. **Done when:** API starts in Docker and readiness fails when PostgreSQL is unavailable.
- [ ] **T033 — Implement terminal authentication middleware.** Validate bearer token hash and terminal/store ownership. **Done when:** unknown/revoked terminal and mismatched store are rejected; secrets never appear in logs.
- [ ] **T034 — Implement batch request validation.** Validate batch size, event count, event schemas, timestamps, integer-string amounts, and canonical payload hash. **Done when:** malformed batch is rejected before any database row is committed.
- [ ] **T035 — Implement transactional batch acceptance.** Persist batch, event identities, event records, and initial processing states in one transaction. **Done when:** a database failure rolls back the full acceptance transaction.
- [ ] **T036 — Implement duplicate event behavior.** Same event ID + same payload hash is treated as duplicate; same ID + different hash returns a conflict/quarantine result. **Done when:** tests cover both cases across separate API instances.
- [ ] **T037 — Implement duplicate batch behavior.** Same terminal/batch ID + same payload hash returns existing batch status; same ID + changed hash conflicts. **Done when:** retries do not create a second batch.
- [ ] **T038 — Implement batch status endpoint.** Add `GET /api/v1/pos/batches/:batchId` with accepted/processed/pending/duplicate/error counts. **Done when:** status reflects committed DB state and unknown IDs return 404.
- [ ] **T039 — Implement event inspection endpoint.** Add `GET /api/v1/pos/events/:eventId` with immutable event, processing state, dependencies, and posting references. **Done when:** endpoint is read-only and does not expose secrets.

## Phase 5 — Worker and core sale processing

- [ ] **T040 — Implement worker process bootstrap and graceful shutdown.** Start a polling worker with bounded concurrency and SIGTERM handling. **Done when:** worker stops claiming new jobs and closes its DB pool cleanly.
- [ ] **T041 — Implement safe batch claiming.** Claim `ACCEPTED` batches using row locks/`SKIP LOCKED`; keep work bounded and in PostgreSQL. **Done when:** two workers never process the same batch concurrently in the integration test.
- [ ] **T042 — Implement transactional batch processor skeleton.** Process a bounded batch in one transaction and commit final batch status with event/projection changes. **Done when:** forced exception rolls back all batch effects and another worker can retry.
- [ ] **T043 — Implement sale event handler.** Validate sale payload and create sale aggregate/lines idempotently. **Done when:** duplicate application produces one aggregate and one effect.
- [ ] **T044 — Implement immutable financial posting creation for a sale.** Create a signed posting with source event, original day, posting day, currency, and projection sequence. **Done when:** posting is unique per source/line/type and is never updated/deleted.
- [ ] **T045 — Implement store-day totals projection updates.** Update the active generation transactionally from posting deltas. **Done when:** totals equal a direct aggregation of financial postings for the tested store/day/currency.
- [ ] **T046 — Implement the independent simple totals oracle.** Add harness reference calculation based on scenario input/expected facts, not production projection methods. **Done when:** one golden event set produces independently calculated totals and a stable hash.

## Phase 6 — Returns, voids, dependencies, and ordering

- [ ] **T047 — Implement missing-sale dependency parking for returns.** Persist a return with `PENDING_DEPENDENCY` and a dependency row. **Done when:** the return remains durable and has no financial effect while the sale is missing.
- [ ] **T048 — Implement missing-sale dependency parking for voids.** Persist a void that references a missing sale. **Done when:** the void is not discarded and is discoverable by prerequisite sale ID.
- [ ] **T049 — Implement sale-arrival dependency resolver.** When a sale arrives, lock the sale aggregate, find pending children, and resolve them deterministically. **Done when:** return-before-sale and void-before-sale scenarios resolve after restart.
- [ ] **T050 — Implement return quantity/amount validation.** Track cumulative return amounts/quantities per sale line and reject over-return. **Done when:** multiple partial returns cannot exceed the original sale.
- [ ] **T051 — Implement return financial posting.** Apply a return once and create a compensating/negative posting linked to source sale and return event. **Done when:** duplicate return does not change totals twice and return-after-close becomes an adjustment.
- [ ] **T052 — Implement void financial behavior.** A pending void resolved with an unposted sale makes the sale's net effect zero; a void of an already-posted sale creates one compensating reversal. **Done when:** Aptos void-before-sale case contributes zero and duplicate void is blocked.
- [ ] **T053 — Implement dependency timeout/quarantine reporting.** Add age threshold and operational state for permanently unresolved references without deleting events. **Done when:** old pending dependencies are visible and no longer retry in an uncontrolled loop.

## Phase 7 — Business-day close and late adjustments

- [ ] **T054 — Implement business-day row creation/lookup.** Create store-day intervals using store timezone and 02:00 cutoff. **Done when:** interval boundaries are correct and duplicate day creation is harmless.
- [ ] **T055 — Implement open-day posting policy.** Post to original business day while it is open and persist the chosen posting day. **Done when:** original/posting day fields are correct for an open-day sale.
- [ ] **T056 — Implement late-event adjustment policy.** Post late sale/return/void effects to the next open business day and link to original business day. **Done when:** Aptos's $4.50/+450 example passes.
- [ ] **T057 — Implement day-close worker state machine.** Close due days using `OPEN -> CLOSING -> CLOSED`, drain pre-cutoff batches or record dependency-pending exceptions, and create a close record. **Done when:** rerunning the closer is idempotent.
- [ ] **T058 — Implement close-vs-post concurrency protection.** Make posting and close acquire the same business-day lock in consistent order. **Done when:** a concurrency test proves an event is either included before close or posted as a later adjustment, never silently written into a closed day.
- [ ] **T059 — Implement daily totals API.** Add store/day/currency query with status, generation, and totals. **Done when:** response is correct and query is bounded/index-backed.
- [ ] **T060 — Implement adjustments API.** Return late posting rows with original day, posting day, source event and reason. **Done when:** each adjustment can be traced to source and original day.

## Phase 8 — Gift-card protection

- [ ] **T061 — Implement gift-card balance and ledger domain types.** Use currency-safe bigint amounts and immutable redemption entries. **Done when:** arithmetic and currency mismatch tests pass.
- [ ] **T062 — Implement exact online redemption.** Lock/conditionally update the card, check unencumbered balance, and insert redemption/debit atomically. **Done when:** two concurrent $20 attempts on $30 result in exactly one success and $10 balance.
- [ ] **T063 — Implement idempotent online redemption retry.** Reuse redemption event ID and compare payload hash. **Done when:** retry after lost response produces one debit.
- [ ] **T064 — Implement offline lease capacity policy.** Calculate `R + requested <= max(B,0) + L` and enforce per-terminal cap under card-row lock. **Done when:** two 25-unit leases on B=30/L=25 are accepted, while any request that breaches the global inequality is rejected.
- [ ] **T065 — Implement signed lease token.** Sign card, terminal, store, currency, lease ID, cap, expiry and fencing epoch. **Done when:** valid token verifies and modified/expired/fenced claims fail according to policy; token is never logged.
- [ ] **T066 — Implement local offline lease spending.** POS simulator validates lease and reduces local remaining allowance transactionally. **Done when:** terminal cannot spend beyond lease cap and duplicate redemption ID is not applied twice locally.
- [ ] **T067 — Implement lease reconciliation and safe closure.** Validate final offline events, fence lease, apply debits once, close lease, and release unused authority atomically. **Done when:** retries are idempotent and no rights are released before safe terminal closure.
- [ ] **T068 — Implement overspend flagging and report.** Record card overdrawn state and an auditable alert when reconciled balance is negative. **Done when:** Aptos's $20 example is flagged and every simulated overspend appears in the report.
- [ ] **T069 — Implement 40-card / 2–5-store gift-card harness.** Generate concurrent offline leases/redemptions and verify aggregate per-card exposure. **Done when:** every card satisfies its hard limit and every overspend is flagged.

## Phase 9 — Loyalty PN-counter

- [ ] **T070 — Implement pure PN-counter value object.** Support increment earned/burned, component-wise max merge, and balance calculation. **Done when:** unit/property tests prove commutativity, associativity, and idempotency.
- [ ] **T071 — Implement terminal-local loyalty component persistence.** Persist replica-specific cumulative components and operations in SQLite. **Done when:** a terminal restart retains component values and sequence identity.
- [ ] **T072 — Implement central loyalty operation ingestion.** Store unique operations and merge each component using max, not blind addition. **Done when:** duplicate and out-of-order snapshots converge.
- [ ] **T073 — Implement negative-balance debt policy.** Expose debt flag and offset later earnings against negative points before making the remainder spendable. **Done when:** 500−300−300 yields −100; then +150 yields 50 available.
- [ ] **T074 — Add loyalty assessment worked-example tests.** Test both store upload orders and duplicate merges. **Done when:** every order produces −100 and repeated merges do not change it.

## Phase 10 — Deterministic rebuild and snapshots

- [ ] **T075 — Define canonical totals hash format.** Specify selected columns, row ordering, encoding, null/zero representation and SHA-256. **Done when:** identical row sets produce identical hashes independent of DB result order.
- [ ] **T076 — Implement full store-day totals rebuild.** Rebuild a new generation from immutable financial postings, not existing totals. **Done when:** rebuilt rows match direct aggregation and the hash matches.
- [ ] **T077 — Implement shadow-generation publication.** Build without overwriting active totals, validate, catch up, and atomically switch active generation. **Done when:** queries see old complete generation or new complete generation, never a partial one.
- [ ] **T078 — Implement rebuild job API/status.** Expose job ID, counts, watermark, hash, duration and errors. **Done when:** rebuild can be started and inspected without exposing intermediate tables.
- [ ] **T079 — Implement per-store projection sequence.** Allocate committed sequence in the same transaction as posting insert. **Done when:** concurrent commits produce a valid contiguous per-store watermark with no replay gap.
- [ ] **T080 — Implement snapshot creation.** Save projection state, partition sequence, schema/code versions and checksum. **Done when:** snapshot can be loaded and verified.
- [ ] **T081 — Implement snapshot plus tail replay.** Restore a snapshot and replay later immutable postings. **Done when:** result hash equals full rebuild hash.
- [ ] **T082 — Benchmark 10-million-event rebuild path.** Create deterministic synthetic data and compare full replay vs snapshot+tail replay. **Done when:** report includes elapsed time, memory, events processed, snapshot watermark and hash equality. Do not claim a speedup unless measured.

## Phase 11 — Assessment harness and operational reliability

- [ ] **T083 — Implement fixed-seed 100,000-event generator.** Generate required event categories, stores, terminals, amounts and references. **Done when:** same seed creates identical event fixtures.
- [ ] **T084 — Add 12% duplicate upload generation.** Duplicate events preserve event ID and payload. **Done when:** exact duplicate ratio is reported and no extra effects occur.
- [ ] **T085 — Add 48-hour shuffled arrival generation.** Shuffle terminal uploads independently of event occurrence time. **Done when:** late/out-of-order cases are reproducible.
- [ ] **T086 — Add 3% orphan return generation.** Ensure returns precede referenced sales in at least the required scenario set. **Done when:** all are parked/resolved and no event disappears.
- [ ] **T087 — Add 20 store outage simulations.** Stop uploads for selected stores, continue local SQLite writes, then reconnect and upload buffered events. **Done when:** no locally committed event is lost and duplicates do not change totals.
- [ ] **T088 — Implement independent financial invariant checker.** Compare every store/day/currency against the harness oracle and print row-level differences. **Done when:** it detects a deliberately injected wrong posting.
- [ ] **T089 — Implement concurrent reporting load.** Run 50 totals reads/second while batch ingestion and processing run. **Done when:** no read observes a partial batch and latency/error statistics are recorded.
- [ ] **T090 — Add two-replica duplicate race test.** Send the same event concurrently to api-a and api-b. **Done when:** one event record/effect exists and both responses are safely classified.
- [ ] **T091 — Add worker crash/restart test.** Kill a worker during a batch transaction and restart it. **Done when:** the transaction rolls back or commits atomically and retries never duplicate effects.
- [ ] **T092 — Add database-unavailable/reconnect test.** Interrupt PostgreSQL during ingestion and verify safe failure/retry without false durable acknowledgement. **Done when:** local outbox remains pending until the DB commit is confirmed.

## Phase 12 — API coverage, UI, documentation, and packaging

- [ ] **T093 — Complete API contract tests.** Cover all public routes, schemas, auth failures, error codes, pagination and idempotency semantics. **Done when:** OpenAPI/route behavior matches `STACK.md`.
- [ ] **T094 — Build the Ledger Time-Travel Explorer shell.** Add a minimal read-only screen or CLI/HTML report. **Done when:** it displays batch/event state without implementing business logic in the UI.
- [ ] **T095 — Add dependency timeline view.** Show orphan return/void, missing prerequisite, resolution, and linked posting. **Done when:** the Aptos orphan example can be demonstrated end-to-end.
- [ ] **T096 — Add business-day/adjustment inspector.** Show original day, posting day, close status and adjustment links. **Done when:** the +450 late-sale example is visible and Monday remains unchanged.
- [ ] **T097 — Add gift-card exposure inspector.** Show balance, active lease cap total, risk limit, online availability, final spend and overspend alert. **Done when:** the $30/$25/two-store scenario is explainable from the displayed values.
- [ ] **T098 — Add loyalty convergence inspector.** Show per-terminal P/N components, merged balance and debt state. **Done when:** reviewer can reproduce the -100 example.
- [ ] **T099 — Write the 1–2 page DESIGN.md from the actual implementation.** Include assumptions, component diagram, data model, consistency, failure handling, and deliberate omissions. **Done when:** candidate has personally revised it and can explain every decision.
- [ ] **T100 — Write README.md.** Include prerequisites, environment setup, Docker run commands, API examples, test commands, harness instructions, known limits and teardown. **Done when:** a fresh checkout can be run by following only the README.
- [ ] **T101 — Complete Docker Compose orchestration.** Ensure Postgres, both API replicas, worker and simulator start with correct health/dependency ordering. **Done when:** `docker compose up --build` starts everything reproducibly.
- [ ] **T102 — Run a clean end-to-end acceptance pass.** Reset volumes, start from scratch, run migrations/seeds, all tests and the full harness. **Done when:** command outputs and hashes are saved in a report and all mandatory checks pass.
- [ ] **T103 — Review security and privacy.** Search for secrets, public URLs, problem-statement exposure, sensitive logs and accidental local DB files. **Done when:** no secret or private assessment material is committed outside the private project.
- [ ] **T104 — Create and test the submission ZIP.** Put one project folder with DESIGN.md, code/tests, Docker Compose and README in the ZIP; unzip into a clean path and run it. **Done when:** clean extraction and `docker compose up --build` succeed.

## Blockers / human decisions

- [!] **Confirm assessment deadline with Aptos.** The uploaded candidate guidelines list November 28, 2026 at 11:00 PM IST; the current working date is December 4, 2026. Confirm whether an extension or revised submission date exists.
- [ ] **Confirm gift-card $25 interpretation if Aptos provides clarification.** Current locked assumption is in ADR-015: $25 maximum aggregate offline overdraft budget plus a $25 per-lease cap in the worked example; the central allocator enforces the global bound.
- [ ] **Choose whether the optional explorer is React or CLI/HTML.** Default: CLI/HTML report unless backend tasks are complete early.

## Session checkpoint template

At the end of each coding-agent session, append a short checkpoint below:

```text
Date/time:
Tasks completed:
Tests/commands run:
Known failures or blockers:
Next task ID:
Files changed:
Human review needed:
```

Do not mark a task complete based only on code generation. It is complete only after the stated checks are run and the result is recorded.

## Session checkpoints

```text
Date/time: 2026-12-04 (local development machine)
Tasks completed: none marked complete. T001 implemented except its privacy criterion, marked [!] blocked.
Tests/commands run: repository visibility check via GitHub API; git check-ignore -v --no-index over 15 paths; git status --short; git ls-files; credential-shaped string scan over tracked files.
Known failures or blockers: GitHub repository is public ("private": false), so T001 cannot pass and the checkpoint is not pushed.
Next task ID: T001 (finish after making the repository private). T002 is not started.
Files changed: .gitignore (new), IMPLEMENTATION_LOG.md (new), TODO.md (T001 status).
Human review needed: make the repository private; review the ignore policy; confirm the assessment deadline.
```

```text
Date/time: 2026-12-04 (continued session)
Tasks completed: T001 (privacy verified after the owner made the repository private), T002 (Node 24 + npm pin + committed lockfile).
Tests/commands run: unauthenticated GitHub API visibility check (404 = private); node --version; npm --version; cat .nvmrc; npm install --package-lock-only; npm ci; git status --short.
Known failures or blockers: none for Phase 0. Assessment deadline still unconfirmed (human decision).
Next task ID: T003 — Configure strict TypeScript.
Files changed: .nvmrc (new), package.json (new), package-lock.json (new, generated), TODO.md, IMPLEMENTATION_LOG.md.
Human review needed: review the Phase 0 branch `chore/project-setup` and approve merging it into main; confirm whether the earlier public window of the repository needs to be raised with Aptos.
```

```text
Date/time: 2026-12-04 (T003 session)
Tasks completed: T003 — strict TypeScript configuration, ESM module output, first source module.
Tests/commands run: npm run typecheck (exit 0); strictness probes in src/ (TS2322 + TS2375, exit 2); probe removed, typecheck (exit 0); npm run build (exit 0); node import of dist output (loaded); npx tsc --showConfig; git status --short.
Known failures or blockers: none. `main` still lacks T001/T002, so T003 is stacked on `chore/strict-typescript` branched from `chore/project-setup`.
Next task ID: T004 — Configure formatting and linting.
Files changed: tsconfig.json (new), src/shared/service-info.ts (new), package.json (type + scripts + devDependencies), package-lock.json, TODO.md, IMPLEMENTATION_LOG.md.
Human review needed: approve merging the Phase 0 stack (T001/T002 then T003) into main; confirm the ESM + mandatory `.js` import-extension convention for all later modules.
```

```text
Date/time: 2026-12-04 (T004 session)
Tasks completed: T004 — Prettier, ESLint (flat, type-aware), format/format:check/lint scripts.
Tests/commands run: npm run lint (exit 0); npm run format:check (exit 0); npm run typecheck (exit 0); npm run build (exit 0); lint probe with `any` + floating promise (exit 1, both rules fired); npm ls peer-dependency check.
Known failures or blockers: none. T004 stayed on `chore/strict-typescript` to limit branch count, so that branch now carries the whole Phase 0 tooling stack.
Next task ID: T005 — Configure unit testing.
Files changed: eslint.config.js (new), .prettierrc.json (new), .prettierignore (new), .gitattributes (new), package.json (scripts + devDependencies), package-lock.json, TODO.md, IMPLEMENTATION_LOG.md.
Human review needed: approve merging the Phase 0 stack into main; note that `*.md` and `package-lock.json` are excluded from Prettier on purpose.
```

```text
Date/time: 2026-12-04 (T005 session)
Tasks completed: T005 — Vitest unit testing (`test`, `test:watch`, `test:coverage`), first colocated unit test, production build config that excludes tests. Housekeeping: redundant `chore/project-setup` branch removed locally and on origin.
Tests/commands run: CI=true npm test (2 passed, exit 0); npm run test:coverage (exit 0, 100% on the single file); npm run typecheck / lint / format:check / build (all exit 0); find dist (no test output).
Known failures or blockers: none. test:watch not executed (interactive watcher).
Next task ID: T006 — Create the agreed source directory skeleton.
Files changed: src/shared/service-info.test.ts (new), tsconfig.build.json (new), package.json (scripts + devDependencies), package-lock.json, TODO.md, IMPLEMENTATION_LOG.md.
Human review needed: approve merging the Phase 0 stack into main; confirm the colocated-test convention before the module tree grows.
```

```text
Date/time: 2026-12-04 (T006 session)
Tasks completed: T006 — source directory skeleton with boundary documentation (`src/README.md`, layer READMEs, `migrations/README.md`); no empty module trees created.
Tests/commands run: find src migrations (layout); npm test (2 passing, exit 0); npm run lint / format:check / typecheck (all exit 0).
Known failures or blockers: none.
Next task ID: T007 — Add environment configuration validation.
Files changed: src/README.md, src/api/README.md, src/bootstrap/README.md, src/modules/README.md, src/workers/README.md, migrations/README.md (all new), TODO.md, IMPLEMENTATION_LOG.md.
Human review needed: approve merging the Phase 0 stack into main; confirm the decision to defer module trees until each has an implementation.
```

```text
Date/time: 2026-12-04 (T007 session)
Tasks completed: T007 — Zod environment contract, frozen camelCase AppConfig, fail-fast ConfigurationError, .env.example, 12 unit tests.
Tests/commands run: npm test (14 passed, exit 0); npm run typecheck / lint / format:check / build (all exit 0 after one Prettier reformat); built-loader fail-fast demo with empty env; node --env-file=.env.example validation.
Known failures or blockers: none. Prettier initially flagged app-config.ts; fixed with npm run format and all gates re-run.
Next task ID: T008 — Add structured application logging.
Files changed: src/bootstrap/config/app-config.ts (new), src/bootstrap/config/app-config.test.ts (new), .env.example (new), package.json, package-lock.json, TODO.md, IMPLEMENTATION_LOG.md.
Human review needed: approve merging the Phase 0 stack into main; note that secrets are only placeholders in .env.example and both must be ≥ 32 characters.
```

```text
Date/time: 2026-12-04 (T008 session)
Tasks completed: T008 — shared Pino logger with JSON output, request/correlation child loggers and credential redaction; log level vocabulary moved to shared and reused by the environment schema.
Tests/commands run: npm test (23 passed, exit 0); npm run typecheck (initially TS2304, then exit 0); npm run lint / format:check / build (exit 0); built-logger redaction demo.
Known failures or blockers: none outstanding. The TS2304 failure was a real defect the tests could not catch because Vitest transpiles without type checking.
Next task ID: T009 — Add PostgreSQL Docker service.
Files changed: src/shared/logging/log-levels.ts (new), src/shared/logging/logger.ts (new), src/shared/logging/logger.test.ts (new), src/bootstrap/config/app-config.ts, package.json, package-lock.json, TODO.md, IMPLEMENTATION_LOG.md.
Human review needed: approve merging the Phase 0 stack into main; confirm the redaction path list is sufficient before HTTP routes start logging requests.
```
