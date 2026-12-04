# bootstrap

Composition root. This is the only layer allowed to know every concrete implementation.

Responsibilities:

- Load and validate environment configuration (T007).
- Create process-wide dependencies exactly once: the PostgreSQL pool, clock, ID generator,
  and the repositories/services built on them (T010 onward).
- Wire application use cases and expose them to `api/` and `workers/`.
- Own process lifecycle: start, graceful shutdown, pool close.

Rules:

- Wiring only. No business rules, no SQL, no HTTP handling.
- Dependencies are passed by constructor; nothing here is imported by domain or application code.
