# TODO.md — Aptos P2 Implementation Plan

> **Purpose:** This is the execution plan for the Aptos P2 Offline-first POS Ledger. Work from top to bottom. Tasks are grouped into meaningful implementation slices rather than tiny file-level steps. Complete one task at a time; do not start later tasks while the current task is incomplete.
>
> **Before every task:** Read the relevant parts of `PROJECT.md`, `STACK.md`, `CONVENTIONS.md`, `DECISIONS.md`, and `IMPLEMENTATION_LOG.md`. Follow locked decisions. If a requirement or decision conflicts with the repository, stop and ask the human rather than silently changing the design.
>
> **After every task:** Run the stated checks, inspect the diff, update this file and `IMPLEMENTATION_LOG.md` with verified facts, then commit and push a meaningful checkpoint using the Git workflow in `CONVENTIONS.md`. Do not merge to `main` without explicit human approval. Never mark a task complete based only on generated code.
>
> **Task sizing:** Each task should deliver one coherent, testable capability. The agent may make the small internal changes needed to complete that capability, but must not combine unrelated tasks or expand scope without approval.
>
> **Status legend:** `[ ]` Not started · `[x]` Verified complete · `[!]` Blocked / needs human decision.

---

## Phase 0 — Repository and developer tooling (completed)

- [x] **T001 — Create the private project repository and protect assessment material.** Add the project `.gitignore` and verify that secrets, local databases, logs, build output and generated files are not tracked. **Verified when:** repository privacy was checked, ignore rules were tested, and the setup was committed.
  - **Evidence (2026-12-04, `chore/project-setup`, `c39f42b`):** `.gitignore` committed; 15 representative secret/generated paths were checked; `.env.example` remains trackable; working tree had no secrets or generated files. Repository was changed from public to private; unauthenticated GitHub API returned 404, consistent with private visibility. Branch pushed; not merged to `main`.
- [x] **T002 — Pin Node.js and initialise npm.** Add `.nvmrc`, package metadata and lockfile. **Verified when:** Node 24.x is selected and `npm ci` succeeds from the lockfile.
  - **Evidence:** `.nvmrc` is `24`; runtime tested as Node `v24.19.0`; package engine is Node `>=24 <25`; npm lockfile version 3 generated; `npm ci` exited 0.
- [x] **T003 — Configure strict TypeScript and ESM build.** Add strict compiler settings and explicit build output. **Verified when:** typecheck/build pass and strictness probes demonstrate that strict options are active.
  - **Evidence:** `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `noImplicitReturns` and `noFallthroughCasesInSwitch` enabled; `npm run typecheck` and `npm run build` exited 0; deliberate probes triggered the expected type errors.
- [x] **T004 — Configure formatting and linting.** Add Prettier and type-aware ESLint with project scripts. **Verified when:** formatting and lint checks pass and type-aware rules are active.
  - **Evidence:** flat ESLint config, Prettier config, `.gitattributes` and scripts added; `npm run lint` and `npm run format:check` exited 0; deliberate lint probes triggered the expected rules.
- [x] **T005 — Configure unit testing.** Add Vitest and test scripts. **Verified when:** tests run in headless/CI mode and coverage command works.
  - **Evidence:** Vitest and coverage provider pinned; `CI=true npm test` passed; coverage command exited 0; test files are excluded from production build output.
- [x] **T006 — Create the initial source directory boundaries.** Add only the agreed initial directories and concise boundary documentation. **Verified when:** the source layout matches `STACK.md` and there are no purposeless placeholder directories.
  - **Evidence:** `src/README.md`, layer READMEs and migration guidance added; empty module trees were deliberately deferred until implementation requires them.
- [x] **T007 — Validate environment configuration at startup.** Add the Zod environment schema, typed configuration object and safe `.env.example`. **Verified when:** missing/invalid required settings fail fast without exposing secret values, and the example configuration validates.
  - **Evidence:** Zod schema and frozen `AppConfig` added; 12 configuration tests added; `npm test` passed 14 tests; empty environment produced a safe `ConfigurationError`; `.env.example` parsed successfully.
- [x] **T008 — Add structured application logging.** Configure Pino JSON logging, request/correlation context and secret redaction. **Verified when:** tests prove sensitive credentials are redacted and structured logging works.
  - **Evidence (2026-12-04):** shared Pino logger and level vocabulary added; tests cover JSON shape, levels, redaction, context and UUID request IDs; `npm test` passed 23 tests; typecheck, lint, format and build passed.

**Phase 0 state:** T001–T008 are complete. Phase 1 has started with T009. Existing branch/merge approvals and the assessment-deadline question remain in the blockers section below.

---

## Phase 1 — Database foundation and schema

- [x] **T009 — Bring up PostgreSQL and the shared database infrastructure.** Add the PostgreSQL 18.x Compose service with persistent named volume, health check and local environment-based credentials. Implement one bounded `pg.Pool` per process, connection acquisition/release, timeouts and graceful shutdown. Add the timestamped SQL migration runner and its migration-history table. **Done when:** `docker compose up postgres` becomes healthy; data survives container restart; the API/worker can acquire and release a connection; migrations run once and a second run safely reports them as already applied.
  - **Evidence (2026-12-04, `chore/strict-typescript`):** `compose.yaml` adds `postgres:18.7-alpine` with the PostgreSQL 18 volume layout (`/var/lib/postgresql`), named volume, `pg_isready` health check and env-overridable credentials; `docker compose up -d postgres` reached `healthy`, and a probe row survived `docker compose restart postgres` and a container re-create. `src/shared/db/database.ts` provides one bounded pool per process (pool/connection/idle/statement timeouts, one-client transactions whose rollback preserves the original error, a health probe, idempotent close); `src/shared/db/migrations.ts` is the timestamped SQL runner that creates `schema_migrations`, serialises runners with an advisory lock, applies each file once in its own transaction, and refuses an edited applied migration. 8 integration tests exercise this against real PostgreSQL 18.7; 45 tests pass; typecheck, lint, format and build exit 0; `npm run db:migrate` ran twice with exit 0.
- [x] **T010 — Create the core POS event-storage schema.** Add migrations for stores, terminals, ingestion batches, global event identity, immutable POS events, processing state and event dependencies. Include primary/foreign keys, unique constraints, allowed-state checks and indexes required by ingestion, deduplication and dependency lookup. **Done when:** migrations apply cleanly; invalid store/terminal references fail; duplicate terminal/event identity and duplicate dependency rows are rejected; schema constraints are covered by integration tests.
  - **Evidence (2026-12-04, `chore/strict-typescript`):** migration `20261204120000_create_core_event_storage.sql` adds `stores`, `terminals`, `ingestion_batches`, `pos_events`, `event_processing_state` and `event_dependencies` with primary/foreign keys, `UNIQUE (terminal_id, terminal_sequence)` and `UNIQUE (terminal_id, batch_id)`, state `CHECK` constraints, `amount_minor >= 0`, the three event indexes, the dependency lookup index, and the two partial worker-claim indexes. `npm run db:migrate` applied it to the Compose database (58 ms) and a second run reported `applied: []`, `alreadyApplied: 1`; `\dt` lists all six tables. 12 integration tests prove foreign-key rejection for unknown store/terminal/batch/event, duplicate event ID, reused terminal sequence, duplicate dependency rows, invalid batch status/event type/processing status/negative amount, that an unresolved reference is still storable, and that all six indexes exist with the partial predicates. Full suite: 57 tests in 7 files; typecheck, lint, format and build exit 0.
- [x] **T011 — Create the financial, sales and projection schema.** Add sale and sale-line aggregates; immutable financial journal/posting records and lines; business-day/close records; projection generations, store-day totals, per-store processing positions and snapshot metadata. Ensure money columns use integer/bigint minor units and postings link to their source events and original/posting business days. **Done when:** migrations enforce key financial/quantity invariants, journal entries can be linked back to events, totals are unique by generation/store/day/currency, and schema integration tests pass.
  - **Evidence (2026-12-04, `chore/strict-typescript`):** migration `20261204130000_create_financial_sales_projection_schema.sql` adds `sale_aggregates`, `sale_line_aggregates`, `financial_postings`, `business_days`, `business_day_close_records`, `projection_generations`, `active_projection_generation`, `store_day_totals`, `projection_partition_offsets` and `projection_snapshots`. All money and sequence columns are `BIGINT` (verified from `information_schema` and by round-tripping `9007199254740993`); postings carry a foreign key to `pos_events`, both business days, `UNIQUE (source_event_id, posting_line_key, posting_type)` and `UNIQUE (store_id, partition_sequence)`; returned quantity/amount cannot exceed sold values; totals are keyed by `(generation_id, store_id, business_day, currency_code)`. `npm run db:migrate` applied it in 45 ms (17 tables total) and a second run reported `applied: []`, `alreadyApplied: 2`. 14 integration tests cover the constraints; full suite 71 tests in 8 files; typecheck, lint, format and build exit 0.
- [x] **T012 — Create the gift-card and loyalty schema.** Add gift-card balances and immutable card-ledger entries; offline lease and redemption records; loyalty operation and per-replica PN-counter component records. Add currency, amount, status and uniqueness constraints. **Done when:** invalid/non-positive lease amounts and invalid states are rejected; each gift-card redemption and loyalty operation has a stable unique source identity; one loyalty component exists per customer/replica; integration tests verify constraints.
  - **Evidence (2026-12-04, `chore/strict-typescript`):** migration `20261204140000_create_giftcard_loyalty_schema.sql` adds `gift_cards`, `gift_card_leases`, `gift_card_redemptions`, `gift_card_ledger_entries`, `loyalty_operations`, `loyalty_counter_components` and `loyalty_balances`. Lease amounts must be positive and leases must expire after issue; redemption and ledger identity is the source event (`redemption_event_id` primary key, `UNIQUE (source_event_id, entry_type)`); loyalty operations are keyed by their event and capped `points > 0`; components are unique per `(customer_id, replica_id)` and balances per customer. Card and loyalty balances stay signed so overdraft and debt are representable. `npm run db:migrate` applied it in 38 ms (24 tables) and a second run reported `applied: []`, `alreadyApplied: 3`. 10 integration tests cover the constraints; full suite 81 tests in 9 files; typecheck, lint, format and build exit 0.
- [x] **T013 — Implement shared domain primitives and contracts.** Implement the `Money` value object using bigint minor units and explicit currency; canonical JSON serialization and SHA-256; versioned Zod event schemas for all six event types; the store-local business-day calendar using IANA timezones and a 02:00 half-open cutoff; and typed application/domain errors. **Done when:** tests cover exact bigint round-trips, currency mismatch, canonical hashes independent of object key order, invalid event payloads, unknown event types, cutoff boundaries/DST, and stable error mapping.
  - **Evidence (2026-12-04, `chore/strict-typescript`):** `src/shared/money/money.ts` is an immutable `Money` with `bigint` minor units and a mandatory ISO currency (cross-currency arithmetic throws `BUSINESS_RULE_VIOLATION`, JSON is a decimal string, `9007199254740993` round-trips exactly). `src/shared/hashing/canonical-json.ts` serialises sorted, whitespace-free JSON and hashes SHA-256 (`hashCanonical`, `sha256Hex`); payloads hash equally regardless of key order and unsupported values are rejected. `src/shared/events/pos-event.ts` validates schema-version-1 envelopes and all six event types, enforcing header-equals-line-total, unique line ids, a sale reference on return/void and a lease on offline redemption, then hashes canonically. `src/shared/time/business-day.ts` computes the store-local 02:00 half-open day with Luxon (Kolkata and both New York DST transitions tested). `src/shared/errors/app-error.ts` defines the 16 stable codes and `src/api/error-response.ts` maps them to HTTP statuses without echoing unexpected errors. 54 new tests; full suite 135 tests in 15 files; typecheck, lint, format and build exit 0.

## Phase 2 — POS terminal simulator and durable offline outbox

- [x] **T014 — Implement the POS simulator's durable local database and event creation.** Add SQLite migrations for local transactions, event outbox, terminal sequence and offline lease state. Implement atomic local transaction-plus-outbox writes, stable event IDs and transactional sequence allocation. **Done when:** a forced failure before commit leaves neither transaction nor event; a successful commit stores both; restarting the simulator does not reuse identities/sequences; retrying preserves the original event ID and payload.
  - **Evidence (2026-12-04, `chore/strict-typescript`):** `src/modules/simulator/infrastructure/local-migrations.ts` holds four ordered SQLite migrations (local transactions, outbox, terminal sequence, offline leases) recorded in `PRAGMA user_version`; `local-database.ts` opens WAL with `foreign_keys = ON` and `synchronous = FULL`, refuses a newer schema and closes its handle on failure. `local-event-store.ts` writes the local transaction, allocates the per-terminal sequence and inserts the `PENDING` outbox row in one immediate transaction; a retry returns the original event ID, sequence and hash, while different content under the same ID, or a retry from another terminal or store, is rejected as `EVENT_ID_PAYLOAD_CONFLICT`. 10 tests cover commit atomicity, a rejected payload (no rows, no consumed sequence), restart, retry, conflict, terminal/store ownership, per-terminal sequences, one-time migration application with four tables, a newer schema and the lease checks (zero, expired and malformed timestamps). Full suite 157 tests in 18 files after T015; typecheck, lint, format and build exit 0.
- [x] **T015 — Implement offline operation and reliable batch upload.** Add simulator online/offline mode, bounded batch creation, stable batch IDs and canonical payload hashes, retry with bounded exponential backoff/jitter, and durable acknowledgement handling. A local outbox event may be marked acknowledged only after the central API confirms durable acceptance. **Done when:** events created during disconnection survive restart; lost upload responses cause a retry with the same IDs and payload; no event is removed from the outbox before durable acceptance.
  - **Evidence (2026-12-04, `chore/strict-typescript`):** `src/modules/simulator/application/batch-uploader.ts` keeps an online/offline mode, selects one bounded batch at a time and persists its `batch_id` before the first send; the payload is `{batchId, terminalId, storeId, events}` with a canonical `payloadSha256` and is trimmed by bytes before sending, with excluded rows returned to the unbatched pool so a retry never changes membership. `batch-transport.ts` is an injected port: only a resolved send marks the batch `ACKNOWLEDGED` with the API's receipt time. `domain/retry-policy.ts` computes bounded exponential backoff with jitter from an injected random source. `local-outbox-repository.ts` selects the earliest due batch, assigns stable batch IDs, and records attempts. 7 acceptance tests (offline survives restart, ack after acceptance, lost response retried with identical IDs/hash, no immediate retry, batch identity across restart, count and byte bounds, conflict not acknowledged) and 5 retry-policy tests. Full suite 157 tests in 18 files; typecheck, lint, format and build exit 0.

## Phase 3 — Central API and durable ingestion

- [x] **T016 — Start the Fastify API and secure terminal access.** Bootstrap Fastify with validated configuration, shared logger, database pool, request IDs, `/health/live` and `/health/ready`. Implement terminal bearer-token authentication using stored token hashes and verify terminal/store ownership. **Done when:** API starts locally and in Compose; liveness works; readiness fails when PostgreSQL is unavailable; unknown/revoked terminals and store mismatches are rejected; secrets are never logged.
  - **Evidence (2026-12-04, `chore/strict-typescript`):** `src/api/app.ts` builds the single Fastify instance with the shared logger, server-assigned UUID request IDs (`requestIdHeader: false`, echoed as `x-request-id`), `/health/live`, and `/health/ready` that runs `SELECT 1` and returns 503 `DATABASE_UNAVAILABLE` when PostgreSQL is unreachable; unexpected errors go through the stable error map and are logged, never returned. `terminal-authenticator.ts` hashes the bearer token with SHA-256 and matches `terminals.token_hash`, rejecting unknown or revoked terminals (401) and inactive stores (403); `terminal-auth.ts` exposes `requireTerminal`, which additionally rejects a `:storeId` that differs from the registered store (403). `bootstrap/api.ts` and `main.ts` compose and run the `api` role with graceful shutdown; the `Dockerfile` and Compose `api` service run the same process. Verified: local start answered live 200 `{"status":"ok"}` and ready 200 with `latencyMs: 20`, and readiness returned 503 when pointed at a closed PostgreSQL port; `docker compose up -d api` started healthy and answered live/ready 200 on port 3001; `npm test` → 174 passed in 21 files (51 real-PostgreSQL integration tests); `typecheck`, `lint`, `format:check` and `build` exit 0. Details in `IMPLEMENTATION_LOG.md` C.16 and G.18.
- [ ] **T017 — Implement the complete idempotent batch-ingestion API.** Validate batch/event schemas, configured batch count/byte limits, timestamps, integer minor-unit amounts and payload hashes before persistence. In one database transaction, persist the batch, event identities, immutable events and initial processing states. Treat same batch/event ID plus same payload hash as a retry; treat the same ID with different content as a conflict/quarantine case. Implement batch-status and event-inspection endpoints. **Done when:** malformed batches commit no rows; database failure rolls back acceptance; duplicate requests across two API instances create one durable event/effect; changed payload under an existing ID is surfaced as conflict; read-only status/inspection endpoints report committed database state.

## Phase 4 — Central processing and sale/return/void accounting

- [ ] **T018 — Implement the background worker and atomic batch-processing lifecycle.** Add worker bootstrap, bounded polling/concurrency, safe batch claiming with PostgreSQL row locks/`SKIP LOCKED`, transaction-scoped processing, retryable failure handling and graceful SIGTERM shutdown. Process a bounded batch so all event effects, projection changes and final batch status commit atomically. **Done when:** two workers do not claim the same batch concurrently; a forced failure rolls back the batch's effects; another worker can retry it; shutdown stops new claims and closes the pool cleanly.
- [ ] **T019 — Implement sale processing, immutable journal postings and store-day projections.** Validate and persist sale aggregates/lines; create balanced, immutable journal entries/postings with source event, currency, original business day and posting day; update the active store-day projection in the same transaction. Add an independent harness totals oracle that does not reuse production projection code. **Done when:** duplicate sale processing creates one aggregate and one financial effect; journal entries balance per currency; projection totals equal independently aggregated postings for golden sale scenarios; posting records cannot be updated/deleted through application paths.
- [ ] **T020 — Implement return/void dependencies and financial effects.** Park returns and voids whose original sale is missing; when a sale arrives, lock the sale aggregate and resolve pending dependants deterministically. Track cumulative returned quantity/amount per sale line; reject over-returns; ensure a void applies at most once; create compensating postings rather than changing original events. Add an age-based unresolved-dependency/quarantine view. **Done when:** return-before-sale and void-before-sale survive restart and resolve correctly; Aptos's void-before-sale contributes zero net sale; duplicate returns/voids have one effect; over-return is rejected; unresolved dependencies remain visible and are never silently discarded.

## Phase 5 — Business-day close, late adjustments and reporting

- [ ] **T021 — Implement business-day posting, closing and close/post concurrency.** Use each store's IANA timezone and 02:00 half-open business-day boundary. Implement `OPEN → CLOSING → CLOSED`, idempotent close records, immutable closed-day totals and late-event adjustment postings in the next open day linked to the original day. Make posting and closing lock the same store/day row in a consistent lock order; document how unresolved dependencies at close are handled. **Done when:** tests cover 01:59:59, 02:00 and 02:00:01; Aptos's Monday 21:00 sale received Tuesday 09:00 creates Tuesday +450 and leaves Monday unchanged; concurrent close/post tests prove each event is either included before close or posted as a later adjustment; rerunning close is safe.
- [ ] **T022 — Implement daily totals and adjustment query APIs.** Add indexed, bounded read endpoints for store/day/currency totals and adjustment details, including original day, posting day, source event, reason and projection generation. Use a consistent read snapshot for multi-query reports. **Done when:** API contract and integration tests return correct totals and traceable adjustments; unknown stores/days and invalid filters return stable errors; queries use the intended indexes and do not expose partially committed batches.

## Phase 6 — Gift-card protection

- [ ] **T023 — Implement exact online gift-card redemption.** Implement currency-safe gift-card domain logic and a transaction that atomically checks unencumbered balance, debits the card, inserts one immutable redemption/card-ledger entry and records the source event. Make retries idempotent and coordinate concurrent requests through the database, not process memory. **Done when:** two simultaneous $20 redemptions against $30 produce exactly one success and $10 remaining; a retry after a lost response produces no second debit; insufficient balance and currency mismatch are handled correctly.
- [ ] **T024 — Implement globally bounded offline escrow allocation and signed leases.** Implement the locked policy in `DECISIONS.md`: allocate store/terminal spending rights under a card-row lock; enforce the global per-card invariant `outstanding rights <= max(available balance, 0) + configured risk limit` as well as per-lease caps; prevent online redemption from spending funds encumbered by active offline leases; sign lease claims containing card/store/terminal/currency/lease/cap/expiry/fencing information. **Done when:** concurrent allocation cannot exceed the global budget; the assessment's $30 balance / $25 risk limit / two $25 leases permits the demonstrated $20 maximum overdraft; requests exceeding the budget fail; invalid, modified or fenced lease claims fail verification; secrets/tokens are not logged.
- [ ] **T025 — Implement terminal-local offline spending and safe central lease reconciliation.** Make the POS simulator validate its signed lease and decrement local allowance atomically for each unique redemption. On reconnect, ingest redemption events idempotently, validate the lease and cap, safely fence/close the lease, apply debits once, release only confirmed unused rights and flag/report any negative card balance. Add the 40-card, 2–5-store assessment scenario. **Done when:** terminal restart preserves spend state; duplicate offline redemption IDs do not spend twice; old lease rights cannot be reused after safe closure; uncertain leases are not reissued; every card stays within its configured aggregate exposure bound and every overspend is flagged.

## Phase 7 — Loyalty convergence

- [ ] **T026 — Implement the loyalty PN-counter end to end.** Implement a pure PN-counter with per-replica earned/burned components, component-wise maximum merge and balance calculation; persist terminal-local operations/components in SQLite; ingest unique central operations and merge without blind addition; implement the documented negative-balance/debt policy. **Done when:** merge is commutative, associative and idempotent under unit/property tests; the 500 − 300 − 300 example converges to −100 in either store upload order; duplicate event/state merges do not change the result; a later +150 earning leaves 50 spendable points under the documented policy.

## Phase 8 — Deterministic projections, rebuild and snapshots

- [ ] **T027 — Implement deterministic totals hashing and safe shadow-generation rebuild.** Define canonical hash columns, ordering, encoding and null/zero representation. Rebuild totals from immutable financial postings/events into a new generation, validate it against the independent oracle, catch up to a consistent processing watermark and atomically publish the new generation without replacing the active one prematurely. Add rebuild status/progress/hash reporting. **Done when:** identical row sets hash identically regardless of database result order; dropping/rebuilding produces the Aptos-required identical SHA-256; queries see either the old complete generation or the new complete generation, never partial rebuild data; failed rebuilds leave the current generation active.
- [ ] **T028 — Implement verified snapshots and snapshot-plus-tail replay.** Create per-projection/per-partition snapshots containing projection state, committed sequence/watermark, schema/code version and checksum. Restore a verified snapshot and replay only later committed postings/events. Add a deterministic 10-million-event benchmark comparing full replay with snapshot-plus-tail replay. **Done when:** snapshot restore plus tail replay produces the same hash as full rebuild; invalid/incompatible snapshots are rejected safely; benchmark output records elapsed time, memory, event count, watermark and hash equality; no speedup is claimed without measured results.

## Phase 9 — Assessment harness, invariants and failure testing

- [ ] **T029 — Build the fixed-seed assessment data generator.** Generate reproducible stores, terminals and all required event types; create 100,000-event fixtures with 12% exact duplicates, events shuffled within 48 hours, 3% orphan returns and 20 simulated store outages. Include the worked examples as named deterministic scenarios. **Done when:** the same seed produces the same fixtures and documented counts; duplicate events retain the same IDs/payloads; orphan returns precede their sales in the generated arrival order; outage simulation retains local events until reconnect.
- [ ] **T030 — Build independent invariant checkers and concurrency/failure acceptance tests.** Verify store-day totals against an independent oracle/checksum; verify no partial-batch reads under 50 requests/second; test duplicate requests concurrently against both API replicas; kill/restart a worker mid-batch; interrupt PostgreSQL during ingestion; verify gift-card exposure and overspend flags; verify loyalty convergence and projection hashes. **Done when:** each checker detects a deliberately injected defect; all mandatory Aptos harness scenarios pass; test output records commands, counts, failures and hashes without claiming unrun tests.

## Phase 10 — Evaluation experience, documentation and delivery

- [ ] **T031 — Complete API contract tests and the read-only reconciliation explorer.** Verify public route schemas, authentication failures, status codes, pagination and idempotency against `STACK.md`. Build a minimal read-only web view or CLI/HTML report for batch/event states, dependency resolution, business-day adjustments, gift-card exposure/overspend and loyalty convergence. **Done when:** API contract tests pass; the reviewer can demonstrate the Aptos orphan-return, +450 adjustment, $30 gift-card and −100 loyalty examples without business logic being implemented in the UI. The explorer may be omitted only with explicit human approval if mandatory backend work is at risk.
- [ ] **T032 — Finalise deployment, documentation and submission package.** Ensure `docker compose up --build` starts PostgreSQL, both API replicas, workers and the simulator with health/dependency ordering. Write `DESIGN.md` (1–2 pages, based on actual implementation) and `README.md` with prerequisites, configuration, migrations, seed, run, test, harness, rebuild, known limits and teardown instructions. Update `IMPLEMENTATION_LOG.md`; run a clean-volume end-to-end acceptance pass; review security/privacy; create the required ZIP and test it from a clean extraction. **Done when:** a fresh checkout and clean extraction both start successfully; all mandatory checks pass; documentation matches actual behaviour; no secrets or assessment material are exposed publicly; the ZIP contains one project folder and the required design doc, code/tests, Compose configuration and README.

---

## Blockers and human decisions

- [!] **Confirm the assessment submission deadline with Aptos.** The uploaded candidate guidelines list November 28, 2026 at 11:00 PM IST, while development notes are dated December 4, 2026. Confirm whether an extension or revised deadline applies before assuming the submission can still be accepted.
- [ ] **Gift-card example interpretation.** Follow the locked decision in `DECISIONS.md` (ADR-015): the example uses a $25 maximum aggregate offline overdraft budget and a $25 per-lease cap; the central allocator must enforce the global bound. Ask Aptos only if clarification becomes available; do not silently reinterpret the policy.
- [ ] **Explorer presentation choice.** Default to a CLI/HTML report if a web UI threatens mandatory backend work. Use React only if it is already established in `STACK.md` and the human approves the time allocation.
- [ ] **Branch-stack review.** T001–T008 were developed on setup branches that have not all been confirmed merged to `main`. The human must review and approve merges according to `CONVENTIONS.md`; never merge automatically.

## Git workflow reminders

- Use one short-lived branch for a meaningful feature or coherent implementation slice, not a branch for every tiny code edit. Follow `CONVENTIONS.md` for branch prefixes.
- Push after each meaningful, tested checkpoint. Aptos also asks for at least one commit every two hours during the assessment work.
- Use short, professional, human commit messages without `feat:` prefixes or lengthy descriptions. Examples: `Add database migrations`, `Persist POS event batches`, `Resolve orphan returns`, `Protect gift card leases`.
- Run the relevant tests before committing. Push the branch after the checkpoint. Merge a completed feature into `main` only after all relevant tests pass and the human explicitly approves.
- Keep the implementation incremental. Do not generate the entire application in one change.

## Session checkpoint template

Append one checkpoint after each coding-agent session. Record only verified facts.

```text
Date/time:
Current branch:
Tasks completed:
Commit(s) and push status:
Tests/commands run and results:
Known failures or blockers:
Next task ID:
Files changed:
IMPLEMENTATION_LOG.md updated: yes/no
Human review/approval needed:
```

## Session checkpoints — historical evidence

```text
Date: 2026-12-04
Completed: T001–T008.
Evidence: See the completion notes under each task above. Latest recorded Phase 0 result: Pino logger added; 23 tests passed; typecheck, lint, format and build passed.
Next task: T009 — Bring up PostgreSQL and the shared database infrastructure.
Known human decisions: Confirm assessment deadline; review/approve setup branch merges; preserve private repository visibility.
```

```text
Date: 2026-12-04
Current branch: chore/strict-typescript
Tasks completed: T009 — PostgreSQL service, bounded pool and SQL migration runner; T010 — core POS event-storage schema; T011 — financial, sales and projection schema; T012 — gift-card and loyalty schema.
Commit(s) and push status: one commit, "Add PostgreSQL service and migration runner", pushed to origin/chore/strict-typescript.
Tests/commands run and results: docker compose up -d postgres -> healthy; postgres --version -> 18.7; probe row survived restart and image re-create; npm run db:migrate -> applied 20261204120000 (58 ms), second run reported it already applied, exit 0; npm test -> 81 passed in 9 files (44 real-PostgreSQL integration tests); typecheck, lint, format:check, build -> exit 0.
Known failures or blockers: none for T009; the assessment deadline remains an unconfirmed human decision.
Next task ID: T013 — Implement shared domain primitives and contracts.
Files changed: compose.yaml, src/shared/db/{database.ts,migrations.ts,database.integration.test.ts,migrations.test.ts}, src/bootstrap/{database.ts,database.test.ts,migrate.ts}, src/bootstrap/config/app-config.ts + test, .env.example, package.json, package-lock.json, migrations/README.md, src/README.md, TODO.md, IMPLEMENTATION_LOG.md.
IMPLEMENTATION_LOG.md updated: yes
Human review/approval needed: yes — review the T009 commit and approve any merge into main.
```

```text
Date: 2026-12-04
Current branch: chore/strict-typescript
Tasks completed: T013 — shared domain primitives and contracts.
Commit(s) and push status: one commit, "Add shared domain primitives and contracts", pushed to origin/chore/strict-typescript.
Tests/commands run and results: npx vitest run src/shared/events src/shared/time src/shared/money src/shared/hashing src/shared/errors src/api -> 54 passed in 6 files; npm test -> 135 passed in 15 files (44 real-PostgreSQL integration tests); typecheck, lint, format:check, build -> exit 0.
Known failures or blockers: none for T013; the assessment deadline remains an unconfirmed human decision.
Next task ID: T014 — Implement the POS simulator's durable local database and event creation.
Files changed: src/shared/money/{money.ts,money.test.ts}, src/shared/hashing/{canonical-json.ts,canonical-json.test.ts}, src/shared/events/{pos-event.ts,pos-event.test.ts}, src/shared/time/{business-day.ts,business-day.test.ts}, src/shared/errors/{app-error.ts,app-error.test.ts}, src/api/{error-response.ts,error-response.test.ts}, package.json, package-lock.json, TODO.md, IMPLEMENTATION_LOG.md.
IMPLEMENTATION_LOG.md updated: yes
Human review/approval needed: yes — review the T013 commit and approve any merge into main.
```

```text
Date: 2026-12-04
Current branch: chore/strict-typescript
Tasks completed: T014 — POS simulator durable local database and event creation.
Commit(s) and push status: one commit, "Add simulator terminal-local store", pushed to origin/chore/strict-typescript.
Tests/commands run and results: npx vitest run src/modules/simulator -> 9 passed in 1 file; npm test -> 144 passed in 16 files (44 real-PostgreSQL integration tests); typecheck, lint, format:check, build -> exit 0.
Known failures or blockers: none for T014; the assessment deadline remains an unconfirmed human decision.
Next task ID: T015 — Implement offline operation and reliable batch upload.
Files changed: src/modules/simulator/{README.md,infrastructure/{local-migrations.ts,local-database.ts,local-event-store.ts,local-event-store.test.ts}}, src/README.md, package.json, package-lock.json, TODO.md, IMPLEMENTATION_LOG.md.
IMPLEMENTATION_LOG.md updated: yes
Human review/approval needed: yes — review the T014 commit and approve any merge into main.
```

```text
Date: 2026-12-04
Current branch: chore/strict-typescript
Tasks completed: T016 — Fastify API and secure terminal access.
Commit(s) and push status: one commit, "Add Fastify API and terminal authentication", pushed to origin/chore/strict-typescript.
Tests/commands run and results: npx vitest run src/api -> 24 passed in 4 files; npm test -> 174 passed in 21 files (51 real-PostgreSQL integration tests); typecheck, lint, format:check, build -> exit 0. Local API start: /health/live 200, /health/ready 200 (20 ms), readiness 503 DATABASE_UNAVAILABLE against a closed port, server-assigned UUID x-request-id. docker compose build api and up -d api: healthy, live/ready 200 on port 3001; container stopped afterwards.
Known failures or blockers: none for T016. Fixed during the task: a two-argument Fastify onRequest hook that returned undefined hung every request (callback hook with done() now); the Alpine image failed to install better-sqlite3 without a compiler (node:24-slim plus --ignore-scripts). The assessment deadline remains an unconfirmed human decision.
Next task ID: T017 — Implement the complete idempotent batch-ingestion API.
Files changed: src/api/{app.ts,app.test.ts,terminal-auth.ts,terminal-auth.test.ts,terminal-authenticator.ts,terminal-authenticator.integration.test.ts}, src/bootstrap/api.ts, src/main.ts, src/README.md, Dockerfile, .dockerignore, compose.yaml, package.json, package-lock.json, TODO.md, IMPLEMENTATION_LOG.md.
IMPLEMENTATION_LOG.md updated: yes
Human review/approval needed: yes — review the T016 commit and approve any merge into main.
```

---

**Completion rule:** A task is complete only when its acceptance criteria have been run and verified, the result is recorded here and in `IMPLEMENTATION_LOG.md`, and the meaningful checkpoint has been committed and pushed according to `CONVENTIONS.md`. Code generation alone is not completion.
