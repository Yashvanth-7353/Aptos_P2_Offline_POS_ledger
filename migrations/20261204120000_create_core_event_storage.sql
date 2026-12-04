-- Core POS event-storage schema (T010; STACK.md §5.1, §5.2, §5.8).
--
-- Identity and immutability rules encoded here:
--   * pos_events is the global event identity: event_id is the primary key, and
--     (terminal_id, terminal_sequence) is unique so one terminal cannot reuse a sequence.
--   * A batch and every event in it belong to a registered terminal, and the terminal belongs to a
--     registered store, so an event can never point at an unknown store or terminal.
--   * Processing state is a separate mutable row keyed by the immutable event, so lifecycle changes
--     never rewrite accepted events.
--   * reference_event_id and prerequisite_event_id intentionally have no foreign key: a return or
--     void may arrive before the sale it references, and the row must be storable while unresolved.

CREATE TABLE stores (
  store_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  timezone TEXT NOT NULL,
  business_day_cutoff TIME NOT NULL DEFAULT TIME '02:00',
  currency_code CHAR(3) NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'INACTIVE')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE terminals (
  terminal_id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores (store_id),
  -- Only a cryptographic hash of the bearer token is stored; the token itself never reaches the database.
  token_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'REVOKED')),
  last_seen_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (terminal_id, store_id)
);

CREATE TABLE ingestion_batches (
  batch_id UUID PRIMARY KEY,
  terminal_id TEXT NOT NULL REFERENCES terminals (terminal_id),
  store_id TEXT NOT NULL REFERENCES stores (store_id),
  client_created_at TIMESTAMPTZ,
  received_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  payload_sha256 CHAR(64) NOT NULL,
  event_count INTEGER NOT NULL CHECK (event_count > 0),
  status TEXT NOT NULL CHECK (
    status IN (
      'ACCEPTED',
      'PROCESSING',
      'COMPLETED',
      'COMPLETED_WITH_PENDING',
      'FAILED_RETRYABLE',
      'FAILED_FINAL',
      'QUARANTINED'
    )
  ),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  last_error_code TEXT,
  -- batch_id is already globally unique; this documents the retry identity a terminal owns.
  UNIQUE (terminal_id, batch_id)
);

CREATE TABLE pos_events (
  event_id UUID PRIMARY KEY,
  terminal_id TEXT NOT NULL REFERENCES terminals (terminal_id),
  store_id TEXT NOT NULL REFERENCES stores (store_id),
  batch_id UUID NOT NULL REFERENCES ingestion_batches (batch_id),
  terminal_sequence BIGINT NOT NULL,
  schema_version INTEGER NOT NULL,
  event_type TEXT NOT NULL CHECK (
    event_type IN ('sale', 'return', 'void', 'giftcard_redeem', 'loyalty_earn', 'loyalty_burn')
  ),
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

CREATE INDEX idx_pos_events_reference ON pos_events (reference_event_id);
CREATE INDEX idx_pos_events_store_occurred ON pos_events (store_id, occurred_at);
CREATE INDEX idx_pos_events_batch ON pos_events (batch_id);

CREATE TABLE event_processing_state (
  event_id UUID PRIMARY KEY REFERENCES pos_events (event_id),
  status TEXT NOT NULL CHECK (
    status IN (
      'RECEIVED',
      'PENDING_DEPENDENCY',
      'PENDING_LEASE_RECONCILIATION',
      'PROCESSING',
      'APPLIED',
      'REJECTED',
      'QUARANTINED'
    )
  ),
  reason_code TEXT,
  reason_detail TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  posting_business_day DATE,
  processed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE event_dependencies (
  dependent_event_id UUID NOT NULL REFERENCES pos_events (event_id),
  -- No foreign key: the prerequisite sale may not have been received yet.
  prerequisite_event_id UUID NOT NULL,
  dependency_type TEXT NOT NULL CHECK (
    dependency_type IN ('RETURN_REQUIRES_SALE', 'VOID_REQUIRES_SALE')
  ),
  status TEXT NOT NULL CHECK (status IN ('UNRESOLVED', 'RESOLVED', 'REJECTED')),
  resolved_at TIMESTAMPTZ,
  PRIMARY KEY (dependent_event_id, prerequisite_event_id)
);

CREATE INDEX idx_event_dependencies_prerequisite ON event_dependencies (prerequisite_event_id, status);

-- Worker claim path: only batches awaiting processing are scanned, not the whole table.
CREATE INDEX idx_batches_ready ON ingestion_batches (received_at) WHERE status = 'ACCEPTED';

-- Dependency/lease resolution path: only events awaiting resolution are scanned.
CREATE INDEX idx_event_state_pending ON event_processing_state (status, updated_at)
WHERE
  status IN ('RECEIVED', 'PENDING_DEPENDENCY', 'PENDING_LEASE_RECONCILIATION');
