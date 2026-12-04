# STACK.md — P2 Technology, Data Model, APIs, and Implementation Contracts

> **Purpose:** This is the technical source of truth for the stack, runtime boundaries, database contracts, endpoint contracts, transaction rules, worker behavior, and test infrastructure. The coding agent must not casually change a locked technology or schema invariant. If a change is required, write an ADR in `DECISIONS.md` first.

## 1. Locked technology stack

### 1.1 Runtime and backend

- **Runtime:** Node.js 24 LTS. Use `.nvmrc` containing `24`; use a matching Node 24 Docker base image. Do not use Node 26 in this assessment build unless the dependency compatibility is re-verified and the human approves the change. The node-postgres compatibility page currently documents Node 24 support; Fastify 5 requires Node 20 or later. Sources: https://nodejs.org/en/about/previous-releases and https://node-postgres.com/compatibility.
- **Language:** TypeScript, strict mode enabled. Target a modern ECMAScript version supported by Node 24.
- **HTTP framework:** Fastify 5.x. Keep Fastify in the API adapter layer only; domain/application modules must not import Fastify types.
- **Runtime validation:** Zod 4.x. Validate every untrusted HTTP payload, environment variable, and external JSON payload at the boundary. Infer TypeScript types from schemas where practical.
- **PostgreSQL driver:** `pg` (node-postgres) 8.x with connection pooling and parameterized queries. Use raw SQL for correctness-sensitive locking, constraints, and `ON CONFLICT` behavior. Do not introduce an ORM for this assessment; SQL should be explicit and reviewable.
- **Migrations:** `node-pg-migrate` or versioned plain SQL migrations with a single migration runner. Pick one at initial setup and do not mix approaches. Preferred: plain SQL migration files plus a tiny, tested runner so constraints and partial indexes remain visible.
- **Logging:** Fastify's Pino logger. Structured JSON logs; no secrets, full gift-card credentials, or raw terminal bearer tokens.
- **API documentation:** OpenAPI generated from route schemas or maintained in the repository. Swagger UI may be enabled in local/demo mode only.

### 1.2 POS simulator

- **Local database:** SQLite using `better-sqlite3` in the simulator process.
- **Purpose:** Prove durable local transaction + outbox persistence while disconnected. It is a simulator, not a full POS application.
- **Atomicity:** Save the local transaction, event, and outbox row in one SQLite transaction before the simulated sale/return/void is shown as locally committed.
- **Upload:** Reuse the same event IDs on every retry. Delete/mark an outbox row acknowledged only after central durable acceptance is confirmed.

### 1.3 Data stores and deployment

- **Central datastore:** PostgreSQL 18.x (use the latest available 18.x patch image at build time; do not jump to PostgreSQL 19 for this time-boxed assessment just because it is newly released). PostgreSQL 18 is a supported production branch and provides the required ACID, locking, indexing, JSONB, and partitioning capabilities. Source: https://www.postgresql.org/support/versioning/.
- **Cache/broker:** None initially. PostgreSQL is the durable event store and database-backed worker queue. Add a broker only after measuring a real requirement and recording an ADR.
- **Deployment:** Docker Compose. At minimum: `postgres`, `api-a`, `api-b`, `worker`, and `pos-simulator` (the UI may be an optional profile). `docker compose up --build` must start a working environment.
- **Tests:** Vitest for unit/integration tests; real PostgreSQL in Docker for database tests; k6 or a deterministic Node load runner for 50 req/s and 100,000-event harness.
- **Package manager:** npm with committed `package-lock.json`. Use `npm ci` in CI and Docker builds.

### 1.4 Dependency policy

Use only dependencies that have an explicit job. Initial dependency set:

- `fastify` 5.x
- `pg` 8.x
- `zod` 4.x
- `better-sqlite3` (POS simulator only)
- `pino` (Fastify already integrates Pino; avoid a duplicate logger)
- `luxon` or `@js-temporal/polyfill` for IANA timezone/business-day calculations. Preferred: Luxon for simple `DateTime.fromISO(..., { zone })` operations.
- `canonicalize` or a small tested canonical-JSON helper for stable payload hashing. Do not use ordinary `JSON.stringify` as a canonical format when object-key order can differ.
- `vitest` for tests.
- `eslint` + TypeScript ESLint and `prettier` for code quality.
- Optional `@fastify/swagger` and `@fastify/swagger-ui` for local API documentation.

Exact patch versions must be resolved once during project setup and locked in `package-lock.json`. Do not write unbounded dependency ranges into a committed lockfile. Avoid adding date libraries, queue packages, ORMs, or UI libraries without a written reason.

## 2. Runtime processes and deployment topology

One codebase, multiple process roles:

1. `api-a`: Fastify instance, port 3001.
2. `api-b`: Fastify instance, port 3002.
3. `worker`: batch processor, dependency resolver, day-close scheduler, projection rebuild/snapshot worker.
4. `postgres`: one shared PostgreSQL primary for the assessment.
5. `pos-simulator`: SQLite-backed terminal simulator and outbox uploader.
6. Optional `web`: small audit explorer; it is not allowed to delay backend correctness.

Both API replicas are stateless. Do not store correctness-critical state in process memory. All idempotency, lease, business-day, processing, and projection coordination is in PostgreSQL.

### 2.1 Health endpoints

- `GET /health/live`: process is alive; no deep dependency checks.
- `GET /health/ready`: process can accept traffic; verifies DB connection and required migrations.
- Worker exposes a heartbeat/health row or lightweight health endpoint. Readiness must not report healthy if the worker has not started or the database is unavailable.

### 2.2 Shutdown

On SIGTERM:

- Stop accepting new API requests.
- Allow in-flight requests to complete within a configured grace period.
- Stop worker polling and do not claim new batches.
- Allow the current database transaction to commit or roll back.
- Close the PostgreSQL pool and SQLite connection cleanly.
- Do not acknowledge local outbox events unless central durable acceptance has committed.

## 3. Layered architecture and dependency direction

Use a modular monolith with explicit layers:

```text
src/
  bootstrap/                 # composition root; creates dependencies
  shared/                    # Result, errors, clocks, IDs, money, logging contracts
  modules/
    stores/
      domain/
      application/
      infrastructure/
      api/
    terminals/
    ingestion/
    events/
    sales/
    returns/
    voids/
    business-days/
    accounting/
    gift-cards/
    loyalty/
    projections/
    reconciliation/
  workers/
  api/
  main.ts
pos-simulator/
harness/
tests/
migrations/
```

Dependency rules:

- `domain` depends only on language primitives and other domain abstractions; no Fastify, PostgreSQL, SQLite, filesystem, or environment access.
- `application` orchestrates use cases and depends on domain types plus repository/clock/ID interfaces.
- `infrastructure` implements repository interfaces using `pg`, SQLite, cryptography, and system clocks.
- `api` validates HTTP data and calls application use cases. It maps application errors to HTTP responses.
- `bootstrap` wires concrete implementations through constructor injection.
- Domain code must not import repositories' concrete SQL implementations.
- Avoid a generic repository framework. Define small repository interfaces around actual aggregate/use-case needs.

## 4. Global data conventions

### 4.1 Identifiers

- UUIDs for `event_id`, `batch_id`, `lease_id`, `redemption_id`, `posting_id`, `rebuild_job_id`, and similar globally identifiable records.
- `store_id` and `terminal_id` may be readable string IDs in the simulator; database types can be `TEXT`.
- A terminal creates an event ID once, before writing the local outbox. Retries reuse it.
- Keep a stable `terminal_sequence` as a diagnostic/source-order field. Do not use it as a global order across different terminals.

### 4.2 Money and points

- PostgreSQL: `BIGINT` minor units.
- TypeScript: `bigint` internally.
- JSON: decimal strings for values that may exceed `Number.MAX_SAFE_INTEGER`, e.g. `"amountMinor":"1250"`. Never parse such values through JavaScript `number`.
- POS event amounts are positive magnitudes; posting type/sign decides the effect.
- Currency is mandatory on every monetary record; reject cross-currency arithmetic.
- Points use integer `BIGINT`, separate from money.

### 4.3 Timestamps and business dates

- Store instants as PostgreSQL `TIMESTAMPTZ` (UTC-normalized instant).
- Use store `timezone` from the IANA database and a 02:00 local cutoff.
- Persist both occurrence and receipt times. Add processing time separately.
- The server assigns `received_at`; never trust a terminal to provide it.
- A terminal-supplied `occurred_at` may be checked for excessive future skew and assessed for the supported 48-hour late window. Preserve the original value even when quarantined.
- Business-day calculation must be a pure, testable service with DST edge tests.

### 4.4 JSON and hashing

- Raw event-specific payload is `JSONB`, but hash a canonical serialized envelope, not incidental JSON object key ordering.
- Use SHA-256.
- Hash payload identity separately from the daily totals projection hash.
- Hash the defined business columns in a documented stable order; exclude `updated_at`, build ID, durations, and other volatile metadata.

## 5. Core PostgreSQL schema

The following is the required logical schema. The agent may add columns/indexes when justified, but must not remove the invariants. Keep migrations explicit and reviewed.

### 5.1 Stores and terminals

```sql
CREATE TABLE stores (
  store_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  timezone TEXT NOT NULL,
  business_day_cutoff TIME NOT NULL DEFAULT TIME '02:00',
  currency_code CHAR(3) NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ACTIVE','INACTIVE')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE terminals (
  terminal_id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(store_id),
  token_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ACTIVE','REVOKED')),
  last_seen_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (terminal_id, store_id)
);
```

Never store the raw bearer token in the database. For the simulator, generate development tokens through environment/config and store only a cryptographic hash. Authorize that a terminal may submit events only for its registered store.

### 5.2 Batches and immutable POS event log

```sql
CREATE TABLE ingestion_batches (
  batch_id UUID PRIMARY KEY,
  terminal_id TEXT NOT NULL REFERENCES terminals(terminal_id),
  store_id TEXT NOT NULL REFERENCES stores(store_id),
  client_created_at TIMESTAMPTZ,
  received_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  payload_sha256 CHAR(64) NOT NULL,
  event_count INTEGER NOT NULL CHECK (event_count > 0),
  status TEXT NOT NULL CHECK (status IN (
    'ACCEPTED','PROCESSING','COMPLETED','COMPLETED_WITH_PENDING',
    'FAILED_RETRYABLE','FAILED_FINAL','QUARANTINED'
  )),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  last_error_code TEXT,
  UNIQUE (terminal_id, batch_id)
);

CREATE TABLE pos_events (
  event_id UUID PRIMARY KEY,
  terminal_id TEXT NOT NULL REFERENCES terminals(terminal_id),
  store_id TEXT NOT NULL REFERENCES stores(store_id),
  batch_id UUID NOT NULL REFERENCES ingestion_batches(batch_id),
  terminal_sequence BIGINT NOT NULL,
  schema_version INTEGER NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN (
    'sale','return','void','giftcard_redeem','loyalty_earn','loyalty_burn'
  )),
  occurred_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  currency_code CHAR(3),
  amount_minor BIGINT CHECK (amount_minor IS NULL OR amount_minor >= 0),
  reference_event_id UUID,
  customer_id TEXT,
  gift_card_id TEXT,
  payload JSONB NOT NULL,
  payload_sha256 CHAR(64) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (terminal_id, terminal_sequence)
);
CREATE INDEX idx_pos_events_reference ON pos_events(reference_event_id);
CREATE INDEX idx_pos_events_store_occurred ON pos_events(store_id, occurred_at);
CREATE INDEX idx_pos_events_batch ON pos_events(batch_id);

CREATE TABLE event_processing_state (
  event_id UUID PRIMARY KEY REFERENCES pos_events(event_id),
  status TEXT NOT NULL CHECK (status IN (
    'RECEIVED','PENDING_DEPENDENCY','PENDING_LEASE_RECONCILIATION',
    'PROCESSING','APPLIED','REJECTED','QUARANTINED'
  )),
  reason_code TEXT,
  reason_detail TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  posting_business_day DATE,
  processed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE event_dependencies (
  dependent_event_id UUID NOT NULL REFERENCES pos_events(event_id),
  prerequisite_event_id UUID NOT NULL,
  dependency_type TEXT NOT NULL CHECK (dependency_type IN ('RETURN_REQUIRES_SALE','VOID_REQUIRES_SALE')),
  status TEXT NOT NULL CHECK (status IN ('UNRESOLVED','RESOLVED','REJECTED')),
  resolved_at TIMESTAMPTZ,
  PRIMARY KEY (dependent_event_id, prerequisite_event_id)
);
CREATE INDEX idx_event_dependencies_prerequisite
  ON event_dependencies(prerequisite_event_id, status);
```

Notes:

- `pos_events` is immutable after acceptance. Processing status lives separately.
- `event_id` is globally unique UUID. `terminal_sequence` is unique per terminal and detects sequence reuse.
- The identity record and `pos_events` insertion are performed in the same transaction. A separate `event_identities` table may be added if payload identity must outlive partitioned event retention; not needed for the initial non-partitioned assessment schema.
- For a repeated event ID, compare the canonical payload hash. Same hash = duplicate. Different hash = integrity conflict.
- If `batch_id` is retried with same envelope hash, return the existing batch state. Same batch ID with a different hash is a conflict.

### 5.3 Sales, returns, and void aggregate state

```sql
CREATE TABLE sale_aggregates (
  sale_event_id UUID PRIMARY KEY REFERENCES pos_events(event_id),
  sale_reference TEXT NOT NULL UNIQUE,
  store_id TEXT NOT NULL REFERENCES stores(store_id),
  currency_code CHAR(3) NOT NULL,
  original_business_day DATE NOT NULL,
  sale_amount_minor BIGINT NOT NULL CHECK (sale_amount_minor >= 0),
  returned_amount_minor BIGINT NOT NULL DEFAULT 0 CHECK (returned_amount_minor >= 0),
  is_voided BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL CHECK (status IN ('OPEN','PARTIALLY_RETURNED','FULLY_RETURNED','VOIDED')),
  version BIGINT NOT NULL DEFAULT 0
);

CREATE TABLE sale_line_aggregates (
  sale_event_id UUID NOT NULL REFERENCES sale_aggregates(sale_event_id),
  sale_line_id TEXT NOT NULL,
  sold_quantity BIGINT NOT NULL CHECK (sold_quantity > 0),
  sold_amount_minor BIGINT NOT NULL CHECK (sold_amount_minor >= 0),
  returned_quantity BIGINT NOT NULL DEFAULT 0 CHECK (returned_quantity >= 0),
  returned_amount_minor BIGINT NOT NULL DEFAULT 0 CHECK (returned_amount_minor >= 0),
  PRIMARY KEY (sale_event_id, sale_line_id),
  CHECK (returned_quantity <= sold_quantity),
  CHECK (returned_amount_minor <= sold_amount_minor)
);
```

The payload contains line-level identities. The simple assessment harness may use one-line sales, but the data model should support line-level partial returns. Lock the `sale_aggregates` row before changing returned/void state. A sale cannot be voided twice. Recommended assessment policy: a void after a partial return is quarantined unless a correct residual reversal is explicitly implemented and tested.

### 5.4 Immutable financial posting facts and read models

This project is not implementing a complete statutory general ledger because Aptos does not specify a chart of accounts, tax rules, tender settlement, or full debit/credit semantics. Do not invent those. Implement an immutable **financial posting ledger** containing auditable signed effects needed for store-day totals. It is the authoritative source for the daily totals projection.

```sql
CREATE TABLE financial_postings (
  posting_id UUID PRIMARY KEY,
  source_event_id UUID NOT NULL REFERENCES pos_events(event_id),
  posting_line_key TEXT NOT NULL,
  store_id TEXT NOT NULL REFERENCES stores(store_id),
  original_business_day DATE NOT NULL,
  posting_business_day DATE NOT NULL,
  currency_code CHAR(3) NOT NULL,
  posting_type TEXT NOT NULL CHECK (posting_type IN ('SALE','RETURN','VOID_REVERSAL','LATE_ADJUSTMENT')),
  category TEXT NOT NULL CHECK (category IN ('SALES','RETURNS','VOIDS','ADJUSTMENTS')),
  signed_amount_minor BIGINT NOT NULL,
  partition_sequence BIGINT NOT NULL,
  reference_posting_id UUID REFERENCES financial_postings(posting_id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (source_event_id, posting_line_key, posting_type)
);
CREATE UNIQUE INDEX uq_financial_postings_store_sequence
  ON financial_postings(store_id, partition_sequence);
CREATE INDEX idx_financial_postings_partition
  ON financial_postings(store_id, posting_business_day, currency_code);

CREATE TABLE business_days (
  store_id TEXT NOT NULL REFERENCES stores(store_id),
  business_day DATE NOT NULL,
  starts_at TIMESTAMPTZ NOT NULL,
  closes_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('OPEN','CLOSING','CLOSED')),
  closed_at TIMESTAMPTZ,
  unresolved_dependency_count INTEGER NOT NULL DEFAULT 0,
  close_hash CHAR(64),
  PRIMARY KEY (store_id, business_day),
  CHECK (starts_at < closes_at)
);

CREATE TABLE business_day_close_records (
  close_id UUID PRIMARY KEY,
  store_id TEXT NOT NULL,
  business_day DATE NOT NULL,
  closed_at TIMESTAMPTZ NOT NULL,
  totals_snapshot JSONB NOT NULL,
  totals_sha256 CHAR(64) NOT NULL,
  accepted_batch_watermark TIMESTAMPTZ,
  UNIQUE (store_id, business_day),
  FOREIGN KEY (store_id, business_day) REFERENCES business_days(store_id, business_day)
);

CREATE TABLE projection_generations (
  generation_id UUID PRIMARY KEY,
  projection_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('BUILDING','CATCHING_UP','READY','ACTIVE','RETIRED','FAILED')),
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  content_sha256 CHAR(64),
  source_watermarks JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE active_projection_generation (
  projection_name TEXT PRIMARY KEY,
  generation_id UUID NOT NULL REFERENCES projection_generations(generation_id)
);

CREATE TABLE store_day_totals (
  generation_id UUID NOT NULL REFERENCES projection_generations(generation_id),
  store_id TEXT NOT NULL REFERENCES stores(store_id),
  business_day DATE NOT NULL,
  currency_code CHAR(3) NOT NULL,
  sales_minor BIGINT NOT NULL DEFAULT 0,
  returns_minor BIGINT NOT NULL DEFAULT 0,
  voids_minor BIGINT NOT NULL DEFAULT 0,
  adjustments_minor BIGINT NOT NULL DEFAULT 0,
  net_sales_minor BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (generation_id, store_id, business_day, currency_code)
);
```

Financial posting rules:

- A sale posted to its still-open original day creates a `SALE` posting.
- A sale whose original business day is closed creates a `LATE_ADJUSTMENT` posting to the next open day, referencing the original business day.
- A return/void against an already-posted sale creates a compensating posting. If its original business day is closed, it is posted to the next open day as an adjustment.
- If a sale and a pending void are resolved together before the sale has ever been financially posted, preserve both source events and their relationship, but the net result is zero; do not create misleading positive sales revenue that is later silently deleted.
- Do not edit or delete financial postings. Corrections are new compensating postings.
- Totals are projections of `financial_postings`, not manually maintained independent truth.
- A batch's posting writes, projection writes, processing-state updates, and final batch status are committed in one transaction.

Projection bucket semantics: `sales_minor`, `returns_minor`, and `voids_minor` are non-negative magnitude totals for their respective original-day categories. `adjustments_minor` is a signed net amount for late postings (late sale positive; late return/void negative). `net_sales_minor = sales_minor - returns_minor - voids_minor + adjustments_minor`. A posting assigned to an already closed original business day uses category `ADJUSTMENTS`; an on-time sale/return/void uses its matching category. The harness's exact checksum definition is authoritative. The hash must be calculated from canonical rows ordered by `store_id`, `business_day`, and `currency_code`, including the specified total columns only.

### 5.5 Projection sequence and snapshots

Use a transactional per-store projection sequence to support rebuild watermarks. Do not rely solely on `BIGSERIAL` allocation order as a commit-order watermark because concurrent transactions can allocate IDs and commit in a different order.

```sql
CREATE TABLE projection_partition_offsets (
  projection_name TEXT NOT NULL,
  partition_key TEXT NOT NULL,
  last_committed_sequence BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (projection_name, partition_key)
);

CREATE TABLE projection_snapshots (
  snapshot_id UUID PRIMARY KEY,
  projection_name TEXT NOT NULL,
  partition_key TEXT NOT NULL,
  last_committed_sequence BIGINT NOT NULL,
  projection_schema_version INTEGER NOT NULL,
  projection_code_version TEXT NOT NULL,
  snapshot_payload JSONB NOT NULL,
  snapshot_sha256 CHAR(64) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (projection_name, partition_key, last_committed_sequence)
);
```

When a financial posting is committed for a store, lock and increment that store's offset row in the same transaction, and record the assigned sequence in `financial_postings.partition_sequence`. This establishes a committed per-store ordering. Snapshot state records the last sequence it includes.

For rebuild while writes continue: build a shadow generation at a consistent source watermark; replay later postings into the shadow; briefly lock the relevant projection offset rows, catch up the tail, then atomically switch `active_projection_generation`. For the assessment, this can be implemented after basic rebuild works. Never expose a partially rebuilt generation.

### 5.6 Gift-card schema

```sql
CREATE TABLE gift_cards (
  card_id TEXT PRIMARY KEY,
  currency_code CHAR(3) NOT NULL,
  balance_minor BIGINT NOT NULL,
  max_offline_overdraft_minor BIGINT NOT NULL DEFAULT 0 CHECK (max_offline_overdraft_minor >= 0),
  status TEXT NOT NULL CHECK (status IN ('ACTIVE','BLOCKED','CLOSED','OVERDRAWN')),
  version BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE gift_card_leases (
  lease_id UUID PRIMARY KEY,
  card_id TEXT NOT NULL REFERENCES gift_cards(card_id),
  store_id TEXT NOT NULL REFERENCES stores(store_id),
  terminal_id TEXT NOT NULL REFERENCES terminals(terminal_id),
  currency_code CHAR(3) NOT NULL,
  authorized_minor BIGINT NOT NULL CHECK (authorized_minor > 0),
  status TEXT NOT NULL CHECK (status IN ('ACTIVE','RECONCILING','CLOSED','FENCED','QUARANTINED')),
  fencing_epoch BIGINT NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  closed_at TIMESTAMPTZ,
  final_spend_minor BIGINT,
  token_hash CHAR(64) NOT NULL,
  CHECK (issued_at < expires_at)
);
CREATE INDEX idx_gift_card_leases_active ON gift_card_leases(card_id, status);

CREATE TABLE gift_card_redemptions (
  redemption_event_id UUID PRIMARY KEY REFERENCES pos_events(event_id),
  card_id TEXT NOT NULL REFERENCES gift_cards(card_id),
  lease_id UUID REFERENCES gift_card_leases(lease_id),
  store_id TEXT NOT NULL REFERENCES stores(store_id),
  terminal_id TEXT NOT NULL REFERENCES terminals(terminal_id),
  currency_code CHAR(3) NOT NULL,
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  mode TEXT NOT NULL CHECK (mode IN ('ONLINE','OFFLINE')),
  status TEXT NOT NULL CHECK (status IN ('PENDING_LEASE_CLOSE','APPLIED','REJECTED','QUARANTINED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE gift_card_ledger_entries (
  entry_id UUID PRIMARY KEY,
  card_id TEXT NOT NULL REFERENCES gift_cards(card_id),
  source_event_id UUID NOT NULL REFERENCES pos_events(event_id),
  entry_type TEXT NOT NULL CHECK (entry_type IN ('ONLINE_REDEMPTION','OFFLINE_REDEMPTION','TOP_UP','REVERSAL')),
  delta_minor BIGINT NOT NULL,
  currency_code CHAR(3) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (source_event_id, entry_type)
);
```

Lease allocation transaction:

1. Lock the `gift_cards` row `FOR UPDATE`.
2. Verify card is active, currency matches, and balance is not blocked/overdrawn.
3. Sum all active/unclosed lease authorizations for the card.
4. Calculate remaining global authority: `max(0, balance_minor) + max_offline_overdraft_minor - active_authorization_total`.
5. Requested lease must be no greater than remaining global authority and the configured per-terminal cap.
6. Insert lease with fresh `fencing_epoch` and signed lease token; commit.

Online redemption transaction:

1. Lock card row `FOR UPDATE` (or use one atomic conditional update).
2. Calculate `active_authorization_total` for unclosed leases.
3. Accept only if `balance_minor - active_authorization_total >= requested_amount` and card status permits redemption.
4. Insert unique redemption event/ledger entry and decrement balance in the same transaction.
5. Duplicate event ID returns the already committed result, not another debit.

Offline reconciliation transaction:

1. Lock card and lease rows.
2. Verify lease belongs to terminal/store and signature/token hash is valid.
3. Mark lease `RECONCILING` to fence further local use under the protocol.
4. Verify every redemption event is unique, belongs to this lease, has matching card/store/terminal/currency, and aggregate spend is <= authorized amount.
5. Insert any missing gift-card ledger debits exactly once; update central balance; flag if balance < 0.
6. Mark lease `CLOSED`, store final spend, and release unused authority.
7. Commit all reconciliation changes atomically.

Do not reclaim an offline lease merely because `expires_at` passed; an unreachable terminal may still believe it can spend. Require an authenticated close/fencing acknowledgement or a documented trusted-terminal expiry/fencing assumption. The assessment simulator should demonstrate the safe close/reconcile path.

### 5.7 Loyalty schema

```sql
CREATE TABLE loyalty_operations (
  operation_event_id UUID PRIMARY KEY REFERENCES pos_events(event_id),
  customer_id TEXT NOT NULL,
  replica_id TEXT NOT NULL,
  operation_type TEXT NOT NULL CHECK (operation_type IN ('EARN','BURN')),
  points BIGINT NOT NULL CHECK (points > 0),
  cumulative_component_after BIGINT NOT NULL CHECK (cumulative_component_after >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE loyalty_counter_components (
  customer_id TEXT NOT NULL,
  replica_id TEXT NOT NULL,
  earned_component BIGINT NOT NULL DEFAULT 0,
  burned_component BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, replica_id)
);

CREATE TABLE loyalty_balances (
  customer_id TEXT PRIMARY KEY,
  earned_total BIGINT NOT NULL DEFAULT 0,
  burned_total BIGINT NOT NULL DEFAULT 0,
  balance_points BIGINT NOT NULL DEFAULT 0,
  has_debt BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

On ingest, operation identity is unique. Update the replica component with `GREATEST(existing_component, incoming_cumulative_component)`. Recompute balance from component totals or update through a transactionally safe projection. Never add a replicated snapshot's full total repeatedly. Terminal replicas are single writers for their own component; local SQLite transactions serialize changes on that terminal.

### 5.8 Batch and worker support

```sql
CREATE INDEX idx_batches_ready ON ingestion_batches(received_at)
  WHERE status = 'ACCEPTED';
CREATE INDEX idx_event_state_pending ON event_processing_state(status, updated_at)
  WHERE status IN ('RECEIVED','PENDING_DEPENDENCY','PENDING_LEASE_RECONCILIATION');
```

Use bounded batches (initial defaults: max 500 events and max 1 MiB uncompressed request body; tune to harness memory/transaction duration). The exact limits are implementation choices and must be documented.

Workers may claim work using PostgreSQL row locks and `FOR UPDATE SKIP LOCKED`. Keep the claim and application transaction bounded. No external HTTP calls occur while database row locks are held. If a worker crashes before commit, the transaction rolls back and the row becomes eligible again.

## 6. API contracts

All routes are versioned under `/api/v1`. Use JSON. Every error response has a stable `code`, human-readable `message`, and optional `details`/`correlationId`. Do not leak SQL or secrets.

### 6.1 `POST /api/v1/pos/events/batch`

**Purpose:** Durable acceptance of a terminal batch. It does not promise that all dependent business effects have already been applied.

Authentication: terminal bearer credential; verify token hash, terminal active state, and that every event's store matches the terminal's registered store.

Request:

```json
{
  "batchId": "018f0000-0000-7000-8000-000000000001",
  "terminalId": "TERM-12-03",
  "clientCreatedAt": "2026-12-04T15:00:00Z",
  "events": [
    {
      "eventId": "018f0000-0000-7000-8000-000000000101",
      "terminalSequence": "8765",
      "schemaVersion": 1,
      "eventType": "sale",
      "occurredAt": "2026-12-04T14:58:00Z",
      "currencyCode": "USD",
      "amountMinor": "1250",
      "referenceEventId": null,
      "customerId": null,
      "giftCardId": null,
      "payload": {
        "saleReference": "SALE-5001",
        "lines": [{"saleLineId":"L1","sku":"ITEM-1","quantity":"1","amountMinor":"1250"}]
      }
    }
  ]
}
```

Validation:

- Batch non-empty, maximum size enforced, event count/body size bounded.
- Event ID is UUID; terminal sequence is positive integer string.
- Event type is one of the six specified types.
- Timestamp must parse and include an offset/UTC representation.
- `amountMinor` is a non-negative decimal integer string when required; never a decimal/floating-point amount.
- Store ID is not accepted from an untrusted event; derive it from the authenticated terminal registration or verify exact match.
- Event type-specific Zod schema validates payload and required references.
- Canonical payload hash is computed on the server.

Acceptance transaction:

1. Validate the terminal and store.
2. Insert batch identity. Existing same batch ID and same hash returns the existing state. Same ID/different hash returns `409 BATCH_ID_CONFLICT`.
3. For each event, compare event ID and payload hash. New events are inserted; identical events are duplicates; same ID/different hash returns `409 EVENT_ID_PAYLOAD_CONFLICT` and rolls back the batch acceptance transaction.
4. Persist raw events and initial processing state.
5. Commit.

Response: `202 Accepted` for a new durable batch; `200 OK` for an identical batch retry.

```json
{
  "batchId": "018f0000-0000-7000-8000-000000000001",
  "status": "ACCEPTED",
  "receivedAt": "2026-12-04T15:00:01Z",
  "acceptedCount": 1,
  "duplicateCount": 0,
  "processingStatusUrl": "/api/v1/pos/batches/018f0000-0000-7000-8000-000000000001"
}
```

An accepted batch may later become `COMPLETED_WITH_PENDING` if it contains orphan returns/voids or offline gift-card redemptions awaiting lease close.

### 6.2 `GET /api/v1/pos/batches/:batchId`

Returns batch state, counts (accepted, duplicate, applied, pending, rejected/quarantined), received/completed time, retry count, and stable error summaries. Do not return sensitive token material.

### 6.3 `GET /api/v1/pos/events/:eventId`

Returns the immutable event envelope plus current processing state, reason code, dependency links, original business day, posting business day (if applied), and financial posting references. It must not allow modification.

### 6.4 `GET /api/v1/stores/:storeId/daily-totals?businessDay=YYYY-MM-DD`

Returns totals for one store/business day/currency from the active projection generation. Include `businessDayStatus`, `projectionGeneration`, and a freshness/watermark field. Query on the primary for this assessment. Never combine different currencies.

Example:

```json
{
  "storeId": "STORE-12",
  "businessDay": "2026-12-04",
  "currencyCode": "USD",
  "status": "OPEN",
  "totals": {
    "salesMinor": "100000",
    "returnsMinor": "5000",
    "voidsMinor": "0",
    "adjustmentsMinor": "450",
    "netSalesMinor": "95450"
  },
  "projectionGeneration": "..."
}
```

### 6.5 `GET /api/v1/stores/:storeId/adjustments?businessDay=...`

Lists adjustments posted in the requested day, including source event ID, original business day, posting business day, amount, reason (`LATE_EVENT`, `LATE_RETURN`, `LATE_VOID`, etc.), and reference links.

### 6.6 `POST /api/v1/gift-cards/:cardId/leases`

Authenticated store/terminal or central admin operation to issue a bounded offline spending lease.

Request:

```json
{
  "terminalId": "TERM-12-03",
  "storeId": "STORE-12",
  "currencyCode": "USD",
  "requestedAmountMinor": "2500",
  "expiresAt": "2026-12-04T22:00:00Z"
}
```

The service locks the card, calculates active lease commitments, enforces the global invariant `sum(active lease caps) <= max(balance,0) + configured max overdraft`, enforces a per-terminal cap, signs the lease claims, and commits. If insufficient offline authority exists, return `409 INSUFFICIENT_OFFLINE_AUTHORITY`. Return lease ID, authorized amount, expiry and signed token. The signed token is for the local POS simulator; do not log it.

### 6.7 `POST /api/v1/gift-cards/:cardId/redeem`

Online redemption only. Request has unique `redemptionEventId`, `terminalId`, positive `amountMinor` decimal string, and `currencyCode`. Use a transaction/card row lock; only accept if `balance - active_unclosed_lease_authorizations >= request amount`. Insert the event/ledger entry and decrement balance atomically. Same ID/same payload returns the original result; changed payload returns 409. Insufficient amount returns `409 INSUFFICIENT_BALANCE`.

### 6.8 `POST /api/v1/gift-card-leases/:leaseId/reconcile`

Authenticated terminal closure/reconciliation. Request contains the final offline redemption event IDs/amounts, terminal ID, final local counter/sequence, and closure proof/signature. Validate cumulative spend <= lease authorized amount. Fence the lease, insert each debit exactly once, update card ledger/balance, close lease, and release unused authority in one transaction. Reconciliation retry is idempotent. A stale/fenced or mismatched lease is quarantined.

### 6.9 `GET /api/v1/gift-cards/:cardId`

Return central reconciled balance, currency, card status, active lease authorization total, configured overdraft budget, current maximum remaining offline authority, and whether the card is overdrawn. Never expose raw token/signature secrets.

### 6.10 `GET /api/v1/loyalty/:customerId`

Return total earned, total burned, balance points, debt flag, and optionally component summaries. Do not imply negative points can be spent.

### 6.11 Projection rebuild APIs

- `POST /api/v1/admin/projections/rebuild` — restricted admin operation. Starts a shadow-generation rebuild; returns job ID.
- `GET /api/v1/admin/projections/rebuild/:jobId` — returns status, source watermark, records processed, hash, duration and error.

The rebuild must never expose a partially built generation. Publish only after hash validation and catch-up to the final watermark.

### 6.12 Day-close operations

The scheduled worker closes store days automatically. An internal/admin-only endpoint may trigger a close for test purposes, but must call the same application use case as the scheduler. It must not be possible for a public POS terminal to close a business day.

## 7. Core application workflows

### 7.1 Ingestion workflow

- Authenticate terminal.
- Parse/validate complete batch envelope.
- Resolve store and currency from terminal registration/configuration.
- Canonicalize/hash event payloads.
- In one DB transaction persist batch + new events + event-processing rows; handle duplicate/conflict rules.
- Return durable acceptance; terminal retains local outbox until this commit is acknowledged.

### 7.2 Batch worker workflow

- Claim an `ACCEPTED` batch with `FOR UPDATE SKIP LOCKED`.
- In the same bounded transaction load events in deterministic source order for repeatability (e.g. `occurred_at`, `terminal_id`, `terminal_sequence`, `event_id`) but do not infer causal order from timestamps; use explicit reference dependencies.
- Process event type through a dedicated handler.
- A return/void with missing sale creates dependency record and `PENDING_DEPENDENCY` state; no financial effect yet.
- When a sale arrives, insert/lock its aggregate, find pending dependent events using `reference_event_id`, validate them, and resolve in deterministic order under the same transaction.
- Append immutable financial postings for applicable effects; assign original and posting business days.
- Update the active store-day projection and per-store projection sequence in the same transaction.
- Update processing states and batch status.
- Commit. If failure, the complete transaction rolls back; safe retry uses event IDs and unique source-effect constraints.
- Never call an external network service inside this transaction.

### 7.3 Batch atomicity

A reporting query running during batch application may see the old committed projection or the complete new projection after commit. It may never see some but not all of the batch's projection changes. Use one transaction for a bounded batch's financial postings, projection deltas, event states, and batch completion. Pending dependencies have no financial effect until resolution and must be reported as pending rather than silently included.

### 7.4 Business-day close workflow

- A worker periodically finds due open store-day rows.
- Closing and posting operations lock the same store/business-day row.
- Before close, drain all batches durably received before the close cutoff for that store; a batch with unresolved dependencies can finish as pending and be counted in the close exception report.
- Transition OPEN -> CLOSING -> CLOSED in a transaction; store closing totals/hash and a close record.
- Any event whose original day is already CLOSED posts to the next open day as an adjustment linked to the original day.
- If a return is unresolved at close and its sale arrives later, resolve it and post the resulting net correction in the then-open day. Do not rewrite the prior close.
- Exactly 02:00 is assigned to the new business day.

### 7.5 Gift-card lease invariant

Let:

- `B` = centrally reconciled available card balance (can become negative after offline reconciliation).
- `L` = maximum allowed additional offline overdraft for the card.
- `R` = sum of all ACTIVE/RECONCILING lease authorizations that have not been safely closed/fenced.

Lease issue invariant:

`R + requested_lease <= max(B, 0) + L`

Online spend invariant:

`online_amount <= max(0, B - R)`

Per-terminal cap must also be enforced. The exact Aptos example: B=30, L=25, two 25-unit leases => R=50 <= 55; both spend 25 => actual spend 50, overdraft 20 <= 25. For 2–5 stores, split rights so the same aggregate inequality remains true.

A lease is not safe to release because an expiry timestamp alone passed. It is safe to release only after authenticated terminal closure/fencing or a documented secure expiry guarantee. The assessment simulator must demonstrate closure acknowledgement.

### 7.6 PN-counter merge

Each terminal is a single-writer replica for its loyalty component. The local outbox event includes the replica's cumulative component value after each operation. Central merge takes `max(existing, incoming)` per `(customer_id, replica_id, earned/burned component)`. The operation event itself is uniquely stored for audit. Balance is the sum of earned components minus sum of burned components. Duplicate event retries do not alter components again. Initial central points are a designated component. Negative balance means debt; future earnings offset debt before points are spendable.

### 7.7 Rebuild workflow

- Select source ledgers and projection version.
- Record a consistent watermark per projection partition.
- Create BUILDING generation.
- Rebuild into the shadow generation from immutable posting/operation ledgers at/before watermark.
- Catch up later committed events using partition sequence.
- Lock final offsets briefly, catch up remaining tail, validate canonical SHA-256, then atomically switch active generation.
- Retain prior generation for rollback until the new generation has been read successfully.

## 8. Error model

Use typed application errors. Suggested stable codes:

- `VALIDATION_ERROR` (400)
- `UNAUTHENTICATED_TERMINAL` (401)
- `TERMINAL_NOT_AUTHORIZED_FOR_STORE` (403)
- `BATCH_NOT_FOUND` (404)
- `EVENT_NOT_FOUND` (404)
- `BATCH_ID_CONFLICT` (409)
- `EVENT_ID_PAYLOAD_CONFLICT` (409)
- `INSUFFICIENT_BALANCE` (409)
- `INSUFFICIENT_OFFLINE_AUTHORITY` (409)
- `LEASE_ALREADY_CLOSED` (409)
- `DEPENDENCY_PENDING` (not necessarily an HTTP error; expose as processing state)
- `BUSINESS_RULE_VIOLATION` (422)
- `EVENT_QUARANTINED` (422/200 state query depending endpoint)
- `RATE_LIMITED` (429)
- `INTERNAL_ERROR` (500)
- `DATABASE_UNAVAILABLE` (503)

Map low-level errors to stable public errors. Do not return SQL text, stack traces, secrets, or internal credentials.

## 9. Testing and harness contracts

### 9.1 Test layers

- Unit: business-day calendar, money parsing, canonical hashing, state transitions, PN-counter merge, gift-card quota math, return quantity validation.
- Integration: real PostgreSQL uniqueness/transactions/row locks, ingestion, batch processing, day close, gift-card race.
- Concurrency: two API replicas, two workers, duplicate event race, online gift-card race, close-vs-posting race.
- Replay: rebuild totals from immutable postings; compare canonical SHA-256.
- Failure: kill worker mid-transaction, restart API, drop client acknowledgement after commit, simulate terminal outage/reconnect.
- Load: 100,000 event harness and 50 totals reads/second.

### 9.2 Harness generation

- Fixed seed configurable by `HARNESS_SEED`.
- Generate the exact assessment ratios: 12% duplicate uploads, shuffled arrival within 48h, 3% orphan returns, and 20 simulated store outages.
- Use event references, not just sorting, to model return/void dependencies.
- Keep an independent oracle/reference calculator in `harness/verification`; do not call production projection code to calculate expected totals.
- Print seed, event count, number of unique events, duplicates, parked/resolved dependencies, outages, store-day expected/actual hashes, and failure diagnostics.

### 9.3 Core invariants

1. For every event identity, at most one committed domain effect exists.
2. Same event ID with different payload hash is never silently accepted.
3. A return/void cannot apply before its referenced sale exists.
4. Total returned quantity/amount never exceeds original sale quantity/amount.
5. One sale cannot be voided twice.
6. Store-day totals equal aggregation of immutable financial postings for that posting day/currency.
7. A CLOSED business day and its closing record never change.
8. Every late posting references its original business day and is booked in a later open day.
9. Active gift-card lease authorization sum obeys `R <= max(B,0)+L`.
10. Online redemption never spends lease-encumbered funds.
11. Reconciled offline spend per lease never exceeds authorized lease cap.
12. Every actual offline overspend is flagged; configured per-card maximum is never exceeded under the modeled trust assumptions.
13. PN-counter merge is commutative, associative, and idempotent; duplicated operations do not alter totals.
14. Batch projection changes become visible all at once.
15. Canonical read-model hash matches after rebuild.
16. Snapshot restore + replay yields the same read-model hash as full replay.

## 10. Docker Compose expectations

`docker compose up --build` must:

- Start PostgreSQL with a persistent named volume and health check.
- Wait for DB readiness before API/worker startup.
- Run migrations exactly once or safely idempotently.
- Start `api-a` and `api-b` on separate ports/containers with the same environment and shared DB.
- Start worker process(es) that use PostgreSQL to claim work safely.
- Start POS simulator with persistent SQLite volume.
- Provide a sample store, terminal, gift card and initial data in a deterministic seed script.
- Expose API health endpoints.
- Avoid requiring paid external services.

Use open-source Docker images. Never bake credentials into the image or commit `.env` secrets. Commit `.env.example` with safe local defaults only.

## 11. Required documentation outputs

- `README.md`: prerequisites, `docker compose up --build`, migration/seed flow, API examples, tests, harness run, known limitations, teardown, troubleshooting.
- `DESIGN.md`: 1–2 pages, actual component diagram, data model, consistency model, key failure modes and handling, assumptions and deliberate omissions. The candidate must personally review and rewrite the reasoning so it is their own.
- `docs/`: optional detailed architecture, API, and operational notes.

## 12. Official technical references

Use documentation rather than guessing API/library behavior:

- Node.js release/support status: https://nodejs.org/en/about/previous-releases
- Fastify v5 migration/support requirements: https://fastify.dev/docs/latest/Guides/Migration-Guide-V5/
- PostgreSQL version support: https://www.postgresql.org/support/versioning/
- PostgreSQL explicit locking: https://www.postgresql.org/docs/current/explicit-locking.html
- PostgreSQL transaction isolation: https://www.postgresql.org/docs/current/transaction-iso.html
- PostgreSQL `SELECT` / `FOR UPDATE` / `SKIP LOCKED`: https://www.postgresql.org/docs/current/sql-select.html
- PostgreSQL `INSERT ... ON CONFLICT`: https://www.postgresql.org/docs/current/sql-insert.html
- node-postgres: https://node-postgres.com/
- Zod: https://zod.dev/
- SQLite transactions: https://www.sqlite.org/lang_transaction.html
- Vitest: https://vitest.dev/
- k6: https://grafana.com/docs/k6/latest/

Do not assume a library feature based on memory. Check its official documentation before using it.
