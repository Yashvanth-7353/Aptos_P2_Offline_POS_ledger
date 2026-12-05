/**
 * Ordered SQLite migrations for the terminal-local database.
 *
 * SQLite migrations are TypeScript rather than `.sql` files because `tsc` does not copy data files
 * into `dist/`; an embedded migration travels with the build. Versions are contiguous starting at 1
 * and are recorded in `PRAGMA user_version`, so the runner can reject an unknown or newer database
 * instead of silently applying schema it does not understand.
 */

export interface LocalMigration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

export const LOCAL_MIGRATIONS: readonly LocalMigration[] = [
  {
    version: 1,
    name: 'create_local_transactions',
    sql: `
      CREATE TABLE local_transactions (
        event_id TEXT PRIMARY KEY,
        terminal_id TEXT NOT NULL,
        store_id TEXT NOT NULL,
        terminal_sequence INTEGER NOT NULL,
        event_type TEXT NOT NULL CHECK (event_type IN (
          'sale','return','void','giftcard_redeem','loyalty_earn','loyalty_burn'
        )),
        occurred_at TEXT NOT NULL,
        event_json TEXT NOT NULL,
        payload_sha256 TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (terminal_id, terminal_sequence)
      );
    `,
  },
  {
    version: 2,
    name: 'create_event_outbox',
    sql: `
      CREATE TABLE event_outbox (
        event_id TEXT PRIMARY KEY REFERENCES local_transactions(event_id),
        batch_id TEXT,
        status TEXT NOT NULL CHECK (status IN ('PENDING','UPLOADING','ACKNOWLEDGED')),
        attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
        next_attempt_at TEXT,
        last_error_code TEXT,
        acknowledged_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX idx_event_outbox_status_created_at
        ON event_outbox (status, created_at);

      CREATE INDEX idx_event_outbox_batch_id
        ON event_outbox (batch_id);
    `,
  },
  {
    version: 3,
    name: 'create_terminal_sequence',
    sql: `
      CREATE TABLE terminal_sequence (
        terminal_id TEXT PRIMARY KEY,
        last_sequence INTEGER NOT NULL CHECK (last_sequence >= 1)
      );
    `,
  },
  {
    version: 4,
    name: 'create_offline_leases',
    sql: `
      CREATE TABLE offline_leases (
        lease_id TEXT PRIMARY KEY,
        gift_card_id TEXT NOT NULL,
        terminal_id TEXT NOT NULL,
        currency_code TEXT NOT NULL,
        authorized_minor TEXT NOT NULL,
        spent_minor TEXT NOT NULL DEFAULT '0',
        issued_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('ACTIVE','CLOSED','FENCED')),
        CHECK (authorized_minor > '0'),
        -- One canonical non-negative decimal string: zero is exactly '0' and a negative starts
        -- with '-', so a lexical comparison is correct for the accepted format.
        -- julianday() parses ISO-8601 with an explicit offset, unlike a text comparison, which
        -- would accept an already-expired lease when the two timestamps use different offsets.
        -- The NULL guard matters: julianday('not-a-timestamp') is NULL, and a NULL CHECK result
        -- does not fail, so without it a malformed timestamp would be stored as a valid lease.
        CHECK (
          julianday(issued_at) IS NOT NULL
          AND julianday(expires_at) IS NOT NULL
          AND julianday(expires_at) > julianday(issued_at)
        )
      );

      CREATE INDEX idx_offline_leases_terminal_status
        ON offline_leases (terminal_id, status);
    `,
  },
  {
    version: 5,
    name: 'create_local_loyalty',
    sql: `
      CREATE TABLE local_loyalty_components (
        customer_id TEXT NOT NULL,
        replica_id TEXT NOT NULL,
        earned_component TEXT NOT NULL DEFAULT '0',
        burned_component TEXT NOT NULL DEFAULT '0',
        PRIMARY KEY (customer_id, replica_id)
      );

      CREATE TABLE local_loyalty_operations (
        operation_event_id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL,
        replica_id TEXT NOT NULL,
        operation_type TEXT NOT NULL CHECK (operation_type IN ('EARN','BURN')),
        points TEXT NOT NULL,
        cumulative_component_after TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `,
  },
];
