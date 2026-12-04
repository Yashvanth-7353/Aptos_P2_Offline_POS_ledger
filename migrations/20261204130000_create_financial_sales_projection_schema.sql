-- Sales, financial posting, business-day and projection schema (T011; STACK.md §5.3–§5.5).
--
-- This is the financial core. Two rules shape every table here:
--   * Money is always BIGINT minor units in a stated currency. No NUMERIC, no floating point:
--     totals must be reproducible bit-for-bit from the same rows.
--   * Financial facts are immutable. sale_aggregates and sale_line_aggregates track mutable
--     cumulative state; financial_postings and business_day_close_records are append-only. A
--     correction is a new compensating posting, never an edit (ADR-011).

CREATE TABLE sale_aggregates (
  sale_event_id UUID PRIMARY KEY REFERENCES pos_events (event_id),
  sale_reference TEXT NOT NULL UNIQUE,
  store_id TEXT NOT NULL REFERENCES stores (store_id),
  currency_code CHAR(3) NOT NULL,
  original_business_day DATE NOT NULL,
  sale_amount_minor BIGINT NOT NULL CHECK (sale_amount_minor >= 0),
  returned_amount_minor BIGINT NOT NULL DEFAULT 0 CHECK (returned_amount_minor >= 0),
  is_voided BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL CHECK (
    status IN ('OPEN', 'PARTIALLY_RETURNED', 'FULLY_RETURNED', 'VOIDED')
  ),
  -- Optimistic concurrency token, bumped on every aggregate state change.
  version BIGINT NOT NULL DEFAULT 0,
  -- A sale can never report more returned value than it was worth.
  CHECK (returned_amount_minor <= sale_amount_minor)
);

CREATE TABLE sale_line_aggregates (
  sale_event_id UUID NOT NULL REFERENCES sale_aggregates (sale_event_id),
  sale_line_id TEXT NOT NULL,
  sold_quantity BIGINT NOT NULL CHECK (sold_quantity > 0),
  sold_amount_minor BIGINT NOT NULL CHECK (sold_amount_minor >= 0),
  returned_quantity BIGINT NOT NULL DEFAULT 0 CHECK (returned_quantity >= 0),
  returned_amount_minor BIGINT NOT NULL DEFAULT 0 CHECK (returned_amount_minor >= 0),
  PRIMARY KEY (sale_event_id, sale_line_id),
  CHECK (returned_quantity <= sold_quantity),
  CHECK (returned_amount_minor <= sold_amount_minor)
);

-- Append-only signed effects. This table, not sale_aggregates, is the source of every reported total.
CREATE TABLE financial_postings (
  posting_id UUID PRIMARY KEY,
  source_event_id UUID NOT NULL REFERENCES pos_events (event_id),
  -- Identifies the line within its source event, so one event can produce several postings.
  posting_line_key TEXT NOT NULL,
  store_id TEXT NOT NULL REFERENCES stores (store_id),
  original_business_day DATE NOT NULL,
  posting_business_day DATE NOT NULL,
  currency_code CHAR(3) NOT NULL,
  posting_type TEXT NOT NULL CHECK (
    posting_type IN ('SALE', 'RETURN', 'VOID_REVERSAL', 'LATE_ADJUSTMENT')
  ),
  category TEXT NOT NULL CHECK (category IN ('SALES', 'RETURNS', 'VOIDS', 'ADJUSTMENTS')),
  -- Magnitude is positive; posting_type/category decide the direction, so the signed value is explicit.
  signed_amount_minor BIGINT NOT NULL,
  -- Committed per-store ordering used by projection watermarks and snapshot replay.
  partition_sequence BIGINT NOT NULL,
  -- Compensating postings point at the posting they correct; original rows are never touched.
  reference_posting_id UUID REFERENCES financial_postings (posting_id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- One posting per event line and type: this is the idempotency guard for batch reprocessing.
  UNIQUE (source_event_id, posting_line_key, posting_type),
  -- A closed day must be posted after the day it belongs to, never before it.
  CHECK (posting_business_day >= original_business_day)
);

CREATE UNIQUE INDEX uq_financial_postings_store_sequence
  ON financial_postings (store_id, partition_sequence);
CREATE INDEX idx_financial_postings_partition
  ON financial_postings (store_id, posting_business_day, currency_code);

CREATE TABLE business_days (
  store_id TEXT NOT NULL REFERENCES stores (store_id),
  business_day DATE NOT NULL,
  starts_at TIMESTAMPTZ NOT NULL,
  closes_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('OPEN', 'CLOSING', 'CLOSED')),
  closed_at TIMESTAMPTZ,
  unresolved_dependency_count INTEGER NOT NULL DEFAULT 0,
  close_hash CHAR(64),
  PRIMARY KEY (store_id, business_day),
  CHECK (starts_at < closes_at)
);

-- Immutable close report. A CLOSED day's numbers are proven by this row and its hash.
CREATE TABLE business_day_close_records (
  close_id UUID PRIMARY KEY,
  store_id TEXT NOT NULL,
  business_day DATE NOT NULL,
  closed_at TIMESTAMPTZ NOT NULL,
  totals_snapshot JSONB NOT NULL,
  totals_sha256 CHAR(64) NOT NULL,
  accepted_batch_watermark TIMESTAMPTZ,
  UNIQUE (store_id, business_day),
  FOREIGN KEY (store_id, business_day) REFERENCES business_days (store_id, business_day)
);

CREATE TABLE projection_generations (
  generation_id UUID PRIMARY KEY,
  projection_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN ('BUILDING', 'CATCHING_UP', 'READY', 'ACTIVE', 'RETIRED', 'FAILED')
  ),
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  content_sha256 CHAR(64),
  source_watermarks JSONB NOT NULL DEFAULT '{}'::jsonb
);

-- Exactly one active generation per projection; the pointer is switched, never edited in place.
CREATE TABLE active_projection_generation (
  projection_name TEXT PRIMARY KEY,
  generation_id UUID NOT NULL REFERENCES projection_generations (generation_id)
);

CREATE TABLE store_day_totals (
  generation_id UUID NOT NULL REFERENCES projection_generations (generation_id),
  store_id TEXT NOT NULL REFERENCES stores (store_id),
  business_day DATE NOT NULL,
  currency_code CHAR(3) NOT NULL,
  sales_minor BIGINT NOT NULL DEFAULT 0,
  returns_minor BIGINT NOT NULL DEFAULT 0,
  voids_minor BIGINT NOT NULL DEFAULT 0,
  adjustments_minor BIGINT NOT NULL DEFAULT 0,
  net_sales_minor BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (generation_id, store_id, business_day, currency_code)
);

-- Transactional per-store ordering counter. A plain BIGSERIAL is not enough: it allocates on insert
-- but commits later, so it cannot give a committed watermark.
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
