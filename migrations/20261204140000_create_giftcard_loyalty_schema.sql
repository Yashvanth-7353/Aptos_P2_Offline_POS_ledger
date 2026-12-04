-- Gift-card and loyalty schema (T012; STACK.md §5.6, §5.7).
--
-- Two different protection models meet here:
--   * Gift cards protect money. Unclosed lease authorizations are the escrow that bounds offline
--     spending (ADR-015); every debit is an immutable ledger entry keyed by its source event.
--   * Loyalty protects against double counting. Per-replica PN-counter components are merged by
--     component-wise maximum, so a replayed snapshot can never add points twice (ADR-016).

CREATE TABLE gift_cards (
  card_id TEXT PRIMARY KEY,
  currency_code CHAR(3) NOT NULL,
  -- Signed on purpose: a reconciled offline overspend can leave the card below zero, and that
  -- negative balance is the recorded exposure. It is never clamped away.
  balance_minor BIGINT NOT NULL,
  max_offline_overdraft_minor BIGINT NOT NULL DEFAULT 0 CHECK (max_offline_overdraft_minor >= 0),
  status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'BLOCKED', 'CLOSED', 'OVERDRAWN')),
  -- Optimistic concurrency token for allocation and redemption transactions.
  version BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE gift_card_leases (
  lease_id UUID PRIMARY KEY,
  card_id TEXT NOT NULL REFERENCES gift_cards (card_id),
  store_id TEXT NOT NULL REFERENCES stores (store_id),
  terminal_id TEXT NOT NULL REFERENCES terminals (terminal_id),
  currency_code CHAR(3) NOT NULL,
  authorized_minor BIGINT NOT NULL CHECK (authorized_minor > 0),
  status TEXT NOT NULL CHECK (
    status IN ('ACTIVE', 'RECONCILING', 'CLOSED', 'FENCED', 'QUARANTINED')
  ),
  fencing_epoch BIGINT NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  closed_at TIMESTAMPTZ,
  final_spend_minor BIGINT,
  -- Hash of the signed lease token; the token itself is never stored.
  token_hash CHAR(64) NOT NULL,
  CHECK (issued_at < expires_at)
);

CREATE INDEX idx_gift_card_leases_active ON gift_card_leases (card_id, status);

CREATE TABLE gift_card_redemptions (
  redemption_event_id UUID PRIMARY KEY REFERENCES pos_events (event_id),
  card_id TEXT NOT NULL REFERENCES gift_cards (card_id),
  -- Online redemptions have no lease; offline ones always reference the lease they spend.
  lease_id UUID REFERENCES gift_card_leases (lease_id),
  store_id TEXT NOT NULL REFERENCES stores (store_id),
  terminal_id TEXT NOT NULL REFERENCES terminals (terminal_id),
  currency_code CHAR(3) NOT NULL,
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  mode TEXT NOT NULL CHECK (mode IN ('ONLINE', 'OFFLINE')),
  status TEXT NOT NULL CHECK (
    status IN ('PENDING_LEASE_CLOSE', 'APPLIED', 'REJECTED', 'QUARANTINED')
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE gift_card_ledger_entries (
  entry_id UUID PRIMARY KEY,
  card_id TEXT NOT NULL REFERENCES gift_cards (card_id),
  source_event_id UUID NOT NULL REFERENCES pos_events (event_id),
  entry_type TEXT NOT NULL CHECK (
    entry_type IN ('ONLINE_REDEMPTION', 'OFFLINE_REDEMPTION', 'TOP_UP', 'REVERSAL')
  ),
  delta_minor BIGINT NOT NULL,
  currency_code CHAR(3) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- One ledger effect per source event and type: replaying the event cannot debit twice.
  UNIQUE (source_event_id, entry_type)
);

CREATE TABLE loyalty_operations (
  operation_event_id UUID PRIMARY KEY REFERENCES pos_events (event_id),
  customer_id TEXT NOT NULL,
  replica_id TEXT NOT NULL,
  operation_type TEXT NOT NULL CHECK (operation_type IN ('EARN', 'BURN')),
  points BIGINT NOT NULL CHECK (points > 0),
  -- The replica's cumulative component after this operation; merging takes the maximum, never a sum.
  cumulative_component_after BIGINT NOT NULL CHECK (cumulative_component_after >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE loyalty_counter_components (
  customer_id TEXT NOT NULL,
  replica_id TEXT NOT NULL,
  earned_component BIGINT NOT NULL DEFAULT 0,
  burned_component BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- One component per customer and replica: the merge target is unambiguous.
  PRIMARY KEY (customer_id, replica_id)
);

CREATE TABLE loyalty_balances (
  customer_id TEXT PRIMARY KEY,
  earned_total BIGINT NOT NULL DEFAULT 0,
  burned_total BIGINT NOT NULL DEFAULT 0,
  -- Signed: negative points are loyalty debt, not a data error (ADR-016).
  balance_points BIGINT NOT NULL DEFAULT 0,
  has_debt BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
