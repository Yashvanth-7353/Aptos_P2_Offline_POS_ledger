# workers

Background process entry points, run from the same image as the API.

Responsibilities:

- Batch processor: claim `ACCEPTED` batches with `FOR UPDATE SKIP LOCKED` and apply them in one
  bounded transaction (T040–T042).
- Dependency resolver execution and pending-dependency reporting (T049–T053).
- Business-day close scheduler with the `OPEN → CLOSING → CLOSED` transition (T057).
- Projection rebuild and snapshot maintenance (T076–T081).

Rules:

- Workers call the same application use cases the API calls; they do not contain business rules of
  their own.
- No external network calls while holding database locks.
- SIGTERM stops claiming new work and lets the current transaction commit or roll back (T040).
