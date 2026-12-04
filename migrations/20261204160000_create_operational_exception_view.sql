-- Operational exceptions an operator must see: unresolved dependencies and quarantined events.
--
-- TODO T020 requires an age-based view so a parked return/void is never silently forgotten.
-- `age_seconds` uses the event's occurrence time, so a long-parked dependency is easy to rank.

CREATE VIEW v_operational_exceptions AS
SELECT
  'UNRESOLVED_DEPENDENCY'::text AS kind,
  dependency.dependent_event_id AS event_id,
  dependency.prerequisite_event_id AS related_event_id,
  dependency.dependency_type AS reason_code,
  dependency.status::text AS status,
  event.store_id,
  event.occurred_at,
  EXTRACT(EPOCH FROM (clock_timestamp() - event.occurred_at))::bigint AS age_seconds
FROM event_dependencies AS dependency
JOIN pos_events AS event ON event.event_id = dependency.dependent_event_id
WHERE
  dependency.status = 'UNRESOLVED'
UNION ALL
SELECT
  'QUARANTINED_EVENT'::text AS kind,
  state.event_id,
  NULL::uuid AS related_event_id,
  state.reason_code,
  state.status::text AS status,
  event.store_id,
  event.occurred_at,
  EXTRACT(EPOCH FROM (clock_timestamp() - event.occurred_at))::bigint AS age_seconds
FROM event_processing_state AS state
JOIN pos_events AS event ON event.event_id = state.event_id
WHERE
  state.status = 'QUARANTINED';
