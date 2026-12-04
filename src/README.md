# Source layout

One codebase, one deployable, several process roles (ADR-001). This file is the map; if a
directory is not listed here it does not belong in `src/`.

```text
src/
├── bootstrap/     composition root: reads config, builds concrete dependencies, injects them
├── shared/        cross-cutting primitives with no business module ownership
├── modules/       business modules; each owns its own domain/application/infrastructure/api layers
├── api/           HTTP adapter: Fastify instance, route registration, error-to-response mapping
├── workers/       background process entry points (batch processor, day close, rebuild)
└── main.ts        process entry point: selects a role and delegates to bootstrap
```

## Dependency direction

| Layer | May depend on | Must not depend on |
|---|---|---|
| `modules/<name>/domain` | language primitives, other domain types | Fastify, `pg`, SQLite, filesystem, environment, clock/ID side effects |
| `modules/<name>/application` | its domain, port interfaces it declares | concrete repositories, `pg`, Fastify |
| `modules/<name>/infrastructure` | `pg`, `better-sqlite3`, crypto, system clock; implements ports | Fastify controllers, HTTP request objects |
| `modules/<name>/api` | its application use cases | SQL, other modules' repositories |
| `bootstrap` | everything, for wiring only | business rules |
| `api` | application use cases + typed errors | domain persistence details |

`shared` holds only things several modules legitimately need and that own no aggregate — for
example money, canonical hashing, the business-day calendar, typed errors, ID/clock abstractions.
It must not become a general "utils" dumping ground (`CONVENTIONS.md` §3.3).

`shared/db/` holds the process-wide `pg` pool and transaction helper (`database.ts`) and the single
versioned SQL migration runner (`migrations.ts`). Concrete repositories live in their module's
`infrastructure/` layer and receive the pool or a transaction client from the caller.

Enforcement today is review plus ESLint. A machine-checked import-boundary rule will be added when
the first module lands, because a rule over zero files proves nothing.

## Module ownership

Modules are created with their first real implementation, not in advance. Planned, per
`STACK.md` §3 and `TODO.md`: `stores`, `terminals`, `ingestion`, `events`, `sales`, `returns`,
`voids`, `business-days`, `accounting`, `gift-cards`, `loyalty`, `projections`, `reconciliation`.

Each module grows the subdirectories it actually needs (`domain`, `application`,
`infrastructure`, `api`). A module does not have to own all four.

## Directory policy

- A directory appears when it receives its first real file. No empty placeholder trees, no
  `.gitkeep` markers: Git cannot track empty directories anyway, so a placeholder adds noise
  without adding structure.
- Tests are colocated with the module they cover and end in `.test.ts`
  (`CONVENTIONS.md` §4). There is therefore no separate `tests/` tree; integration tests that
  need PostgreSQL live beside the code they exercise and use a real database.
- Test-only helpers live in a `testing/` subdirectory (for example `shared/db/testing/`) and are
  excluded from the production build by `tsconfig.build.json`. They are not part of the runtime.
- `pos-simulator/` and `harness/` are separate top-level processes and appear when their phases
  start (Phase 3 and Phase 11).
