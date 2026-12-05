# DECISIONS.md — Architecture Decision Records (ADRs)

> **Purpose:** This file records the final design choices, the alternatives considered, and why each decision was made. The coding agent must treat decisions marked **LOCKED** as authoritative. Do not refactor them because another pattern is fashionable or because a simpler-looking implementation is available. If new evidence requires a change, append a new ADR with status `PROPOSED`, explain impact/migration/tests, and wait for human approval before implementation.

## Decision governance

- Status values: `LOCKED`, `PROPOSED`, `SUPERSEDED`.
- An ADR records one decision, not a list of unrelated implementation preferences.
- Never delete an old ADR. A later approved ADR supersedes it and explains why.
- Implementation must match accepted decisions. If code and ADR disagree, report the mismatch; do not silently choose one.
- The candidate must understand and be able to defend each locked decision before submission.

---

## ADR-001 — Use a modular monolith, not microservices

**Status:** LOCKED  
**Context:** P2 requires related transactional changes: event state, financial postings, daily projections, gift-card records, loyalty records, and batch status. The assessment has a 24-hour time box and requires a reproducible Docker Compose deployment.

**Decision:** Use one TypeScript codebase divided into domain/application/infrastructure/API modules. Deploy two stateless API replicas and one or more worker processes from the same image. They share PostgreSQL.

**Why:**

- The core invariants need atomic PostgreSQL transactions.
- A single deployable codebase avoids unnecessary inter-service networking, service discovery, distributed transactions, and independent deployment pipelines.
- Module boundaries still allow code ownership and later extraction if metrics prove it necessary.
- It is simpler to run and evaluate with `docker compose up`.

**Alternatives rejected:**

- One microservice per event type: too much infrastructure and cross-service consistency work.
- One giant application/controller: no meaningful domain boundaries and difficult tests.

**Consequences:** Enforce dependency direction and narrow module interfaces. Do not allow modules to query each other's tables directly except through documented application/repository ports.

## ADR-002 — Node.js 24 LTS + TypeScript + Fastify 5

**Status:** LOCKED  
**Context:** The implementation needs a supported runtime, typed domain logic, a lightweight HTTP adapter, and a stack that can be built quickly.

**Decision:** Use Node.js 24 LTS, TypeScript strict mode, and Fastify 5.x.

**Why:**

- TypeScript helps model event discriminated unions, money value objects, application contracts, and typed errors.
- Fastify keeps HTTP concerns small and has a clear plugin/route model.
- Node 24 is documented as supported by node-postgres and is an LTS line. Fastify 5 requires Node 20 or later.

**Alternatives rejected:**

- Node 26 for this build: newer LTS, but the current node-postgres compatibility page documents Node 24 and not Node 26. Avoid adding compatibility uncertainty during the assessment.
- NestJS: viable, but adds framework conventions/boilerplate that are not needed for a small modular monolith.
- Python/FastAPI: viable, but this project has selected TypeScript for shared API/domain typing and the candidate's chosen implementation path.

**Consequences:** Pin Node 24 in `.nvmrc` and Docker. Resolve exact package versions once and commit `package-lock.json`. Do not mix Fastify versions or use Nest patterns.

## ADR-003 — PostgreSQL 18.x as the authoritative central database

**Status:** LOCKED  
**Context:** The system requires cross-replica uniqueness, row-level concurrency control, multi-table transactions, queryable event history, JSON payloads, and rebuildable projections.

**Decision:** Use PostgreSQL 18.x (latest available 18.x patch at setup) as the only authoritative central database.

**Why:**

- ACID transactions coordinate event identity, postings, projections, and processing state.
- Primary/unique/check constraints enforce invariants even when two API replicas race.
- Row locks and conditional updates support card, sale, and business-day aggregate concurrency.
- JSONB supports versioned event payload envelopes.
- PostgreSQL can also provide a durable database-backed worker queue at this assessment scale.

**Alternatives rejected:**

- In-memory state: not shared across replicas and lost on restart.
- SQLite centrally: not selected for multi-replica write coordination.
- Kafka as the primary source of truth: not required by the workload; financial DB transactions would still need an outbox/coordination design.
- PostgreSQL 19 for this time-boxed build: newly released on November 19, 2026; use the mature supported 18.x line to reduce ecosystem/tooling risk.

**Consequences:** Use one shared primary in Compose. A production evolution could add replicas/backups/CDC, but no multi-region active-active claim is made.

## ADR-004 — Use SQLite locally for terminal durable outbox

**Status:** LOCKED  
**Context:** Offline-first behavior must exist at the terminal edge. A central server alone cannot prove that a disconnected terminal retains a transaction before upload.

**Decision:** The POS simulator uses a local SQLite database. The local transaction record and its upload-outbox event are inserted in one SQLite transaction.

**Why:**

- Proves local durability while the terminal is offline.
- Supports retries without losing the original event ID.
- Keeps the simulator small and real enough to model outbox semantics.

**Alternatives rejected:**

- In-memory event array: lost on process restart and does not prove offline durability.
- Direct upload before local persistence: loses the local transaction if connectivity fails.
- Central-only fake offline mode: does not demonstrate terminal-side durability.

**Consequences:** The simulator must persist event IDs and pending uploads across restarts. It removes an outbox event only after central durable acceptance, not merely after sending the HTTP request.

## ADR-005 — Immutable inbound POS event log is the source of transaction history

**Status:** LOCKED  
**Context:** Finance needs audit history, idempotent ingestion, and the ability to reconstruct projections. Events may arrive late, duplicated, and out of order.

**Decision:** Accepted POS event envelopes are append-only. Store processing state and derived results separately. Never update/delete the original event payload to “fix” a transaction.

**Why:**

- Preserves what the terminal actually reported.
- Enables audit, replay, and forensic investigation.
- Makes duplicate detection and event provenance explicit.
- Corrections can be represented as later compensating facts.

**Alternatives rejected:**

- Mutable current-state rows only: loses original transaction history.
- Rewriting a sale when a return/void arrives: destroys auditability and makes replay difficult.

**Consequences:** Event schema is versioned. Processing state is a separate mutable table. Original event identity/hash never changes. Accepted business corrections are new events or postings.

## ADR-006 — Promise exactly-once effects, not exactly-once delivery

**Status:** LOCKED  
**Context:** A terminal can lose an acknowledgement and retry. Requests can be routed to either API replica. Network-level exactly-once delivery cannot be guaranteed.

**Decision:** Use at-least-once upload with stable terminal-generated event IDs. Enforce effectively-once effects with PostgreSQL uniqueness and atomic transactions.

**Why:**

- A retry is expected and harmless.
- A shared database enforces identity across replicas/restarts.
- Event effect creation and processing completion commit together.

**Alternatives rejected:**

- Claiming exactly-once HTTP delivery: not a realistic network guarantee.
- In-memory dedupe map: not shared or restart-safe.
- “Check then insert” without a unique constraint: races under concurrency.

**Consequences:** Same ID/same canonical payload hash is a duplicate. Same ID/different payload hash is an integrity conflict, quarantined/rejected. Every domain effect has a unique source-event/effect key.

## ADR-007 — Store immutable event payload separately from processing state

**Status:** LOCKED  
**Context:** The event is historical input, while processing status changes over time.

**Decision:** `pos_events` stores immutable accepted event facts; `event_processing_state` stores the mutable lifecycle (`RECEIVED`, `PENDING_DEPENDENCY`, `APPLIED`, etc.).

**Why:**

- Operational retries must not mutate history.
- State transitions can be audited and retried independently.
- Read-model rebuilds do not depend on overwriting original payloads.

**Alternatives rejected:**

- One row with mutable event fields/status: couples history and workflow state.

**Consequences:** Foreign keys link processing state to the event. Only processing-state columns can be updated; event payload/identity columns are immutable at the repository/database privilege boundary.

## ADR-008 — Use explicit dependency resolution for returns and voids

**Status:** LOCKED  
**Context:** Aptos explicitly tests a return before its source sale and a void before its source sale. Arrival order is not causal order.

**Decision:** A return/void referencing a missing sale is durably parked in an `event_dependencies` relation. When the sale arrives, the resolver locks the sale aggregate, validates dependent events, and resolves them in a stable order inside a transaction.

**Why:**

- Missing prerequisites are a normal delayed-delivery condition, not immediate proof of invalidity.
- A durable dependency index makes the event discoverable after restart.
- Sale-level locking protects partial-return and void invariants.

**Alternatives rejected:**

- Drop/reject missing reference immediately: fails Aptos's worked example.
- Hold only in application memory: lost on restart.
- Sort all events by timestamp and assume order: timestamps can be skewed and events can be 48 hours late.

**Consequences:** Pending dependencies have age metrics and a quarantine/manual-review policy after a documented threshold. Return quantity/amount cannot exceed the original. A sale cannot be voided twice. Partial-return-then-void policy must be explicit.

## ADR-009 — Keep occurrence time, receipt time, processing time, and posting day separate

**Status:** LOCKED  
**Context:** Offline terminals upload events late. Stores close at 02:00 local time. Late facts cannot rewrite closed reports.

**Decision:** Persist `occurred_at`, server-assigned `received_at`, `processed_at`, `original_business_day`, and `posting_business_day` as distinct concepts.

**Why:**

- Occurrence time determines the original business day.
- Receipt time identifies how late the event was and which close window it crossed.
- Processing time is operational metadata, not transaction time.
- Posting day records the immutable accounting decision.

**Alternatives rejected:**

- One `timestamp` field: ambiguous and causes late-event/day-close errors.
- Use server receipt time as event time: misattributes offline sales.

**Consequences:** Business-day calculation uses store IANA timezone and a half-open 02:00 interval. Posting decisions are persisted as immutable financial postings so projections can replay exactly. Store clock skew is monitored and handled through a documented policy.

## ADR-010 — Close days through a coordinated state transition and adjustments

**Status:** LOCKED  
**Context:** A day closes at 02:00. A late event cannot mutate its published totals. Close may race with an ingestion/processing worker.

**Decision:** Model business days as `OPEN -> CLOSING -> CLOSED`. Posting and closing lock the same `business_days` row. Drain all batches durably received before the cutoff or explicitly record their unresolved dependency state before close. After closure, post late effects as adjustments in the next open day with a reference to the original day.

**Why:**

- A shared row lock serializes the close-vs-post decision.
- The close record captures the exact report/hash at close.
- Pending dependencies can remain visible without silently changing the closed day later.

**Alternatives rejected:**

- Cron job that simply updates a status without coordinating posting: race condition.
- Reopen/change a closed report when a late event appears: violates Aptos.
- Assign every event using the current date: wrong for offline transactions.

**Consequences:** Exactly 02:00 belongs to the new business day. A batch received before cutoff must be applied or marked dependency-pending before close completes. If a dependency resolves after close, its net correction is posted to the next open day.

## ADR-011 — Use an immutable financial posting ledger, not an invented full general ledger

**Status:** LOCKED  
**Context:** P2 needs auditable sales/return/void/adjustment effects and daily totals. It does not specify tax treatment, tender settlement, chart of accounts, or a full double-entry accounting model.

**Decision:** Implement immutable signed `financial_postings` as the authoritative source for the store-day totals projection. Each posting links to its source event, original business day, posting business day, currency, category and reference posting where applicable. Do not claim this is a complete statutory/general ledger.

**Why:**

- Gives a clear append-only accounting-effect history.
- Supports exact daily totals and adjustments.
- Avoids inventing financial semantics that Aptos did not specify.
- Leaves a clean path to a balanced double-entry general ledger if the business later supplies chart-of-account and tax/tender rules.

**Alternatives rejected:**

- Mutable daily totals as source of truth: not auditable/rebuildable.
- Invent a complete debit/credit mapping without the required business facts: risks incorrect financial claims.

**Consequences:** Daily totals are projections of immutable posting facts. Gift-card and loyalty balances have their own immutable operation ledgers. `DESIGN.md` explicitly notes full accounting, tax and settlement are out of scope.

## ADR-012 — Use integer minor units and TypeScript BigInt

**Status:** LOCKED  
**Context:** Aptos explicitly requires integer minor units. JavaScript `number` uses binary floating point and has a safe-integer bound.

**Decision:** Store monetary values as PostgreSQL `BIGINT`, use TypeScript `bigint`, and expose decimal integer strings over JSON for amounts that may exceed `Number.MAX_SAFE_INTEGER`. Every amount carries a currency code.

**Why:**

- Avoids floating point rounding errors.
- Avoids JavaScript safe-integer precision loss.
- Supports currency-specific minor-unit exponents.

**Alternatives rejected:**

- `number`/floating-point money.
- Database floating-point columns.
- Hardcoding two decimals for every currency.

**Consequences:** Add `Money` value object/pure helpers; JSON serialization must explicitly convert bigint to string. Do not pass bigint through `JSON.stringify` without an explicit serializer.

## ADR-013 — Use database-backed workers; do not add Kafka/Redis initially

**Status:** LOCKED  
**Context:** Need durable batch processing, retry after worker crash, and two API replicas. Assessment volume is 100,000 events; no broker throughput requirement is specified.

**Decision:** PostgreSQL stores batches and processing state. Workers claim independent jobs using `FOR UPDATE SKIP LOCKED` and perform bounded transactions.

**Why:**

- Fewer infrastructure dependencies.
- A single transaction can update processing state and projections.
- Compose setup remains straightforward.
- PostgreSQL provides the durable queue primitives required at this scale.

**Alternatives rejected:**

- Kafka/RabbitMQ from day one: adds broker/outbox/consumer coordination without a demonstrated need.
- Redis as the authoritative job state: would introduce another consistency boundary.

**Consequences:** Keep worker transactions short, use bounded batches, never perform external network I/O while holding locks, monitor queue depth and oldest pending age. If measured backlog/throughput requires a broker later, record a new ADR and use a transactional outbox/CDC design.

## ADR-014 — Batch financial application is atomic

**Status:** LOCKED  
**Context:** Aptos requires concurrent total queries at 50 requests/second to never see a partly applied batch.

**Decision:** In one PostgreSQL transaction, apply the eligible effects for a bounded batch, update processing states, update projections, and set final batch processing status. Readers see the previous committed state or the entire new committed batch.

**Why:**

- Directly proves the no-partial-batch invariant.
- PostgreSQL MVCC makes uncommitted changes invisible to ordinary readers.
- Crash before commit rolls back the batch's financial effects.

**Alternatives rejected:**

- Increment totals event-by-event in separate transactions.
- Expose a partially applied batch and rely on UI hiding it.

**Consequences:** Batch size/body size are bounded; a batch with pending dependencies may complete as `COMPLETED_WITH_PENDING`. Resolution of an old pending event occurs atomically with the batch that supplies its missing dependency.

## ADR-015 — Use a hybrid global escrow lease + per-terminal cap for offline gift cards

**Status:** LOCKED  
**Context:** Aptos requires a configurable hard bound on worst-case overspend. Its worked example has a $30 card and two offline stores each spending $25; total spend is $50 and overdraft is $20, within the configured $25 example limit.

**Decision:** Maintain a per-card maximum offline overdraft budget `L`, a per-terminal/store lease cap, and a central allocator. Let `B` be the centrally reconciled card balance and `R` the sum of all active/unclosed lease authorizations. Enforce `R <= max(B,0) + L`. Online spendable balance is `max(0, B - R)`. Each offline redemption is authorized against its local lease. Close/reconcile a lease only after authenticated terminal fencing/closure; then apply actual debits and release unused authority atomically.

**Why:**

- Per-terminal caps limit individual exposure.
- Global allocation prevents 2–5 (or more) stores from each receiving an independent limit that multiplies unboundedly.
- The invariant proves that worst-case offline spending is no more than positive central balance plus configured overdraft budget.
- Online spending cannot consume funds encumbered by active offline leases.

**Worked example:** B=$30, L=$25. Issue two $25 leases: R=$50 <= $55. If both stores spend $25, actual spend is $50 and overdraft is $20 <= $25.

**Alternatives rejected:**

- Independent per-store limits without a global allocator: total authorization grows with store count and can violate a hard global risk limit.
- Central online balance check while terminal is offline: impossible during network loss.
- Reclaim leases solely by timestamp expiry: a disconnected terminal may still believe it can spend.

**Consequences and assumptions:**

- Lease token binds card, terminal, store, currency, cap, expiry, lease ID and fencing epoch; sign it with an environment-provided HMAC key.
- The terminal locally persists redemptions and prevents reuse of a lease/redemption ID.
- A lease stays fully encumbered until the terminal's final redemption batch is reconciled and the lease is safely closed/fenced.
- The simulator models authenticated closure. Real-world guarantees require trusted terminal time/secure device state or operational fencing.
- This is deliberately conservative: active leases reduce online available balance and create customer friction.
- Aptos's wording “offline limit per card $25” is ambiguous as to whether $25 is a per-terminal allowance or global risk cap. The implementation treats $25 as the configured maximum aggregate overdraft budget and also applies a $25 per-lease cap in the worked example. The global inequality is the actual guarantee. Document this assumption in `DESIGN.md`.

## ADR-016 — Use a PN-counter with terminal-level single-writer components for loyalty

**Status:** LOCKED  
**Context:** Several offline stores can earn/burn points; arrival order must not change merged balance. Aptos gives 500 points, two offline burns of 300, final -100.

**Decision:** Use a PN-counter. Every POS terminal is a stable single-writer replica component. It stores cumulative earned and burned components locally and sends operation identity plus cumulative component values. Central merge takes component-wise maximum. Balance equals sum(earned components) minus sum(burned components). Negative points represent loyalty debt; future earnings offset debt before becoming spendable.

**Why:**

- Merge is commutative, associative and idempotent.
- Duplicate state snapshots do not double-count.
- Different terminal upload orders converge.
- It maps directly to Aptos's example and Level 3 requirement.

**Alternatives rejected:**

- Apply point deltas in arrival order: duplicate/out-of-order delivery can corrupt balances.
- One shared store component without a local coordination guarantee: multiple disconnected terminals in the same store may both write it.
- Full ordered per-customer central log: possible but more difficult while disconnected.

**Consequences:** Terminal IDs are stable replica IDs. Each terminal serializes its local component updates in SQLite. Every original operation has a unique event ID for audit. A PN-counter guarantees convergence, not prevention of offline overspending; the documented debt policy handles the negative result.

## ADR-017 — Separate immutable domain facts from mutable read projections

**Status:** LOCKED  
**Context:** Aptos requires dropping and rebuilding totals with an identical SHA-256, plus fast snapshots at 10 million events.

**Decision:** Immutable `financial_postings`, gift-card ledger entries, loyalty operation facts, and business-day close records are the rebuild sources. Store-day totals and current balances are disposable projections. Rebuild into a shadow generation, validate hash, catch up to a stable watermark, then atomically switch the active generation.

**Why:**

- A read-model failure does not destroy source facts.
- Shadow build avoids serving an incomplete report.
- A committed per-store sequence watermark prevents snapshot/replay gaps.
- Deterministic facts preserve posting-day decisions made at the time of processing.

**Alternatives rejected:**

- Drop active table and rebuild in place: queries see empty/partial data.
- Use wall clock/current rules during replay: not deterministic.
- Treat a snapshot as source of truth: snapshots are only an optimization.

**Consequences:** Canonical hash input is explicitly defined. A projection generation has status and watermark. Snapshots include schema/code version, payload, sequence and hash. Full replay remains available for verification.

## ADR-018 — Do not use a generic ORM; use explicit parameterized SQL with node-postgres

**Status:** LOCKED  
**Context:** Critical behavior depends on exact PostgreSQL transaction, lock, conditional update and conflict semantics. The assessment panel may inspect and question those decisions.

**Decision:** Use `pg` with connection pools, explicit SQL repositories, transaction-scoped clients, and versioned SQL migrations.

**Why:**

- Makes `FOR UPDATE`, `SKIP LOCKED`, `ON CONFLICT`, transaction isolation, and `RETURNING` visible.
- Avoids hidden ORM query/transaction behavior.
- Keeps implementation small for the 24-hour scope.

**Alternatives rejected:**

- Full ORM for every table: adds abstractions around the most important SQL semantics.
- Raw SQL embedded in controllers: violates module boundaries.

**Consequences:** Centralize SQL in infrastructure repositories. Domain/application services cannot import `pg`. Use parameterized statements only. Use transaction-scoped repository/context instances.

## ADR-019 — Use deterministic harness and independent oracle

**Status:** LOCKED  
**Context:** The harness must replay 100,000 events and compare every store-day total/checksum. A test that calls the production projection function to calculate expected output can reproduce the same defect and give false confidence.

**Decision:** Use fixed-seed data generation and an independently implemented, deliberately simple reference calculator in `harness/verification`.

**Why:**

- Failures are reproducible.
- Expected results do not come from the code under test.
- The harness can print the precise event/store/day causing a mismatch.

**Alternatives rejected:**

- Random non-seeded generation only.
- Assert only HTTP 200 responses.
- Use production projection logic to create its own expected checksum.

**Consequences:** Harness reports seed, counts, event IDs, expected/actual rows, and hashes. Keep generated data and load scripts in `harness/`, separate from app code.

## ADR-020 — UI is optional and must not delay correctness

**Status:** LOCKED  
**Context:** The assessment scores architecture and correctness, not visual polish. Candidate has 24 hours.

**Decision:** Build a small Ledger Time-Travel & Reconciliation Explorer or CLI/HTML report only after Level 1 and Level 2 invariants pass.

**Why:**

- It helps reviewers inspect dependency resolution, day-close adjustments, gift-card exposure, loyalty convergence, and rebuild hashes.
- It makes design decisions demonstrable.
- It should not consume time needed for tests and reliability.

**Alternatives rejected:**

- Build a full POS/finance dashboard before core processing works.
- Treat UI status as proof of data correctness.

**Consequences:** UI reads only query models and never owns business logic or authoritative balances.

## ADR-021 — Use a minimal immutable posting ledger, not mutable aggregate totals as truth

**Status:** LOCKED  
**Context:** Store-day totals need to be reconstructed and late adjustments need traceability.

**Decision:** `financial_postings` contains one immutable fact per accepted financial effect. `store_day_totals` is only a projection. Gift-card and loyalty have separate domain-specific immutable ledgers/operations.

**Why:**

- Totals can be rebuilt.
- Every amount links to its source event and original/posting day.
- Reversal and adjustment semantics remain explicit.

**Consequences:** Do not mutate `financial_postings`. Projection updates happen in the same transaction as posting insertion. The initial implementation does not purport to implement statutory double-entry accounting without the missing business rules.

---

## ADR-022 — Drain a store's accepted backlog before sealing its business day

**Status:** LOCKED  
**Context:** ADR-010 requires the close to coordinate with posting workers and to account for every batch durably received before the close cutoff. The first T021 implementation sealed the day without draining: it recorded accepted-but-unprocessed batches in the close snapshot and let their events post as adjustments on the next open day. That kept the close short, but it turned revenue the store had already delivered before the cutoff into an adjustment, so the day's report understated what the store actually sold that day and the "adjustment" column absorbed worker backlog.

**Decision:** A close drains the store's accepted backlog before it seals.

- The closer loops: claim the oldest `ACCEPTED`/`FAILED_RETRYABLE` batch for that store with `received_at < closes_at` using `FOR UPDATE` (not `SKIP LOCKED`), process it through the normal batch processor in its own transaction, and repeat until nothing claimable remains (bounded at 1,000 batches per close).
- It then seals in a separate transaction. Sealing re-counts the backlog under the store ledger lock and refuses to seal while any qualifying batch remains (`BacklogNotDrainedError`); the closer drains again and retries, up to three attempts, and otherwise fails as a retryable business-rule error so the scheduler tries later.

**Why:**

- An event durably received before the cutoff belongs to that business day. Draining makes the report match the rule instead of moving delivered revenue forward.
- `FOR UPDATE` waits for a batch another worker already claimed, so the close cannot seal while an in-flight batch's effects are still uncommitted. `SKIP LOCKED` would skip exactly that batch and silently push its events into an adjustment.
- Reusing the batch worker keeps claiming, idempotent replay, event-state writes and the attempt bound in one place. A poison batch exhausts its attempts and becomes `FAILED_FINAL` instead of blocking the close forever.
- The re-check at seal time closes the window between the last drain and the seal (a batch accepted while the drain was finishing). It takes no batch lock, so the close cannot form a lock cycle with a worker or a drain, both of which lock the batch row first and the store ledger second.
- Adjustments keep their meaning: they represent events that genuinely arrived after the cutoff, not events the close failed to process.

**Consequences:** A close can take longer and can wait on an in-flight claim, which is the intended behaviour; lock/statement timeouts make a stuck close fail retryably. Each drained batch commits on its own, so a crash loses at most the batch in flight. The close record's `undrainedBatches` snapshot is now always `0`, which is evidence the invariant held rather than a backlog report. `closeInTransaction` is the sealing step only and refuses an undrained day, so callers that compose their own transaction must drain first. Failures of a drained batch follow normal worker policy (retry, then `FAILED_FINAL`), and the day closes with those events absent rather than with them misfiled as adjustments.

---

## Pending decisions that are deliberately not agent-owned

The following may be refined only with human approval and documented evidence:

- Whether the UI is React or a CLI/HTML explorer.
- Exact batch max event count/body size after measuring transaction duration.
- Exact retry/backoff values for transient database/worker failures.
- Exact event retention/archival duration.
- Whether a production deployment uses PostgreSQL read replicas, CDC, or a message broker.
- Real hardware trust/fencing mechanism for offline POS leases.
- More complete refund/void/tax/tender policy if Aptos provides additional business rules.

Until approved, use the assumptions in `PROJECT.md` and `STACK.md`.
