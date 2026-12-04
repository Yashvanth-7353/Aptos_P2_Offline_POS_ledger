# modules

Business modules. Each module owns one bounded concept and its internal layers.

```text
modules/<module>/
├── domain/           entities, value objects, policies (no I/O)
├── application/      use cases; declares repository/clock/ID ports
├── infrastructure/   PostgreSQL/SQLite implementations of those ports
└── api/              optional HTTP adapter for this module's use cases
```

Rules:

- A module appears with its first real implementation, not in advance.
- Another module may call a module's public application or domain interface. It may not import
  that module's infrastructure or query its tables directly (ADR-001).
- There is no generic `BaseRepository<T>`. Ports are small and shaped by the use case that needs
  them (`CONVENTIONS.md` §3.3).
- A transaction is owned by the application use case, which passes a transaction-scoped repository
  to collaborators; no repository silently commits its own nested transaction.
