# CONVENTIONS.md — Engineering, Code Quality, and AI-Agent Rules

> **Purpose:** These rules apply to every file, test, migration, script, and documentation change. They translate the user's requested production-codebase standards and Aptos's coding guidelines into enforceable repository conventions.

## 1. Non-negotiable project rules

1. Read `PROJECT.md`, `STACK.md`, `DECISIONS.md`, and `TODO.md` before implementing a task.
2. Implement only the next unchecked task (or the exact task explicitly assigned by the human). Do not silently start unrelated work.
3. `PROJECT.md` defines the problem and business requirements. `STACK.md` defines the technical contracts. `DECISIONS.md` contains locked decisions. Do not contradict these files.
4. Do not invent new product requirements. When an assessment detail is underspecified, follow the assumption recorded in `PROJECT.md`/`DECISIONS.md`; if no assumption exists, stop and document the ambiguity for the human rather than silently guessing.
5. Do not change a locked design decision. Propose an ADR in `DECISIONS.md` and obtain human approval before changing it.
6. Keep the assessment solution and problem statement private. Do not push to a public repository, share with another candidate, or paste the problem statement into public issue trackers.
7. Commit meaningful, working progress to the candidate's own GitHub repository at least once every two hours, as the original assessment instructions require. Do not create empty or misleading commits merely to satisfy cadence; each commit should represent a coherent checkpoint.
7. AI assistance is permitted by the candidate guidelines, but the candidate must understand and be able to explain every line. Make small, reviewable changes and explain them in the final task summary. Never claim the candidate personally designed/understood something that they have not reviewed.
8. The final 1–2 page `DESIGN.md` must reflect the candidate's own reasoning. The agent may prepare a factual draft, but the candidate must personally review, revise, and be able to defend it.
9. Never mark a TODO task complete until the acceptance criteria have actually been run and passed. Report any unrun test honestly.
10. Prefer the simplest design that preserves the documented invariant. “Production-minded” does not mean adding unnecessary infrastructure or abstractions.

## 2. TypeScript and language rules

- Use TypeScript strict mode. Do not weaken `strict`, `noImplicitAny`, `strictNullChecks`, or `noUncheckedIndexedAccess` to make compilation easier.
- Avoid `any`. If an external value is untrusted, type it as `unknown`, validate it, then narrow it.
- Use explicit types for public interfaces, domain entities, use-case inputs/outputs, repository ports, and API contracts. Infer local variables where the type is obvious.
- Use `async`/`await`; do not create unhandled promise chains.
- Prefer `const`. Use `let` only when reassignment is required. Do not use `var`.
- Prefer small pure functions for deterministic calculations and domain policies. Use classes where they provide cohesive domain behavior, lifecycle, or dependency injection; do not create classes that are only one-method wrappers without value.
- Use `bigint` for money and points internally. Do not cast `bigint` to `number` for arithmetic or JSON serialization. Convert to decimal strings at API/log boundaries.
- Never use floating-point arithmetic for money, gift-card balances, loyalty points, or integer quantities.
- Validate all external inputs at the boundary using Zod. Do not scatter ad hoc `typeof` checks through domain code.
- Avoid non-null assertions (`!`). If a value is required, validate or handle the missing case explicitly.
- Do not use `@ts-ignore` or `@ts-expect-error` without an explanation and a narrowly scoped reason. Prefer fixing the type model.
- Do not use mutable global state for application data, event identities, balances, or coordination.

## 3. OOP, domain modeling, and modularity

### 3.1 Design goals

- Use domain-driven boundaries: `events`, `sales`, `returns`, `voids`, `accounting`, `business-days`, `gift-cards`, `loyalty`, `ingestion`, and `projections` own distinct business concepts.
- Keep HTTP, persistence, business rules, and UI concerns separate.
- Use dependency inversion: application/domain layers depend on interfaces; infrastructure supplies concrete PostgreSQL/SQLite implementations.
- Use constructor injection through a composition root. Do not instantiate database pools or concrete repositories inside domain entities or use cases.
- Prefer composition over inheritance. Inheritance is allowed only for a real substitutable relationship; do not create a deep class hierarchy.
- Encapsulate invariants in domain services/aggregates or dedicated policies. Do not duplicate gift-card quota, day-close, return-validation, or PN-counter rules in multiple controllers.
- Keep module APIs narrow. Another module must call a public application/domain interface, not reach into its internal SQL repository.

### 3.2 Suggested object responsibilities

- `Money`: immutable value object; currency + `bigint` minor amount; equality/add/subtract require matching currencies.
- `BusinessDayCalendar`: pure service mapping an instant + store timezone + cutoff to a business-day key and interval.
- `EventEnvelope`: immutable validated event metadata; event-specific payloads are discriminated unions.
- `EventIdentityService`: canonical payload hashing and duplicate/conflict classification.
- `BatchIngestionService`: batch validation/persistence orchestration.
- `BatchProcessor`: transactional orchestration for a bounded batch.
- `SaleAggregate`: validates cumulative returns and void status under a repository/transaction lock.
- `DependencyResolver`: records pending return/void references and resolves them when the sale arrives.
- `PostingPolicy`: calculates original business day vs posting business day and whether an entry is an adjustment.
- `GiftCardLeasePolicy`: computes lease capacity and online available balance using the documented inequality.
- `GiftCardRedemptionService`: coordinates atomic online redemption and lease reconciliation.
- `PnCounter`: pure merge/balance operations; repository handles durable components.
- `ProjectionRebuilder`: creates shadow generations, replays immutable facts, verifies hash, and switches the active generation.

These names are design guidance, not a requirement to create every class if a smaller cohesive module is clearer. Keep one source of truth for every invariant.

### 3.3 Avoid overengineering

- No generic “BaseRepository<T>” abstraction unless several concrete repositories genuinely share the same behavior.
- No service locator or hidden global dependency registry.
- No microservices or network calls between modules.
- No event-bus framework just to invoke an in-process handler.
- No speculative plugin system, reflection-based dependency injection, or generic workflow engine.
- No broad “utils” dumping ground; place helpers in the domain/module that owns their meaning.

## 4. File and directory conventions

- Use the structure in `STACK.md`.
- One primary exported class or cohesive set of functions per file.
- File names use `kebab-case.ts`; class/type names use `PascalCase`; functions/variables use `camelCase`; constants use `UPPER_SNAKE_CASE` only for true global constants.
- Test files end in `.test.ts` or `.spec.ts` and live beside the module or in the matching `tests/` subtree. Keep test naming consistent.
- SQL migration files are timestamped and immutable after being applied. Never edit a migration already used by another environment; create a new migration.
- Do not commit generated `dist/`, coverage, logs, local SQLite databases, `.env`, or Docker volumes.
- Keep `.env.example` current; no secrets in Git.

### 4.1 Git branch, commit, push, and merge workflow

These rules apply to every meaningful implementation task. The goal is to keep `main` stable, preserve a clear development history, and make it easy to review and roll back a feature.

#### Branch strategy

- Keep `main` as the stable, integration-ready branch. Do not develop directly on `main` and do not push ordinary task commits directly to it.
- Create a new branch from the latest `main` for each independently meaningful feature, bug fix, test improvement, infrastructure change, or documentation change.
- Use short, lowercase, hyphen-separated branch names with a clear category prefix:
  - `feature/<short-description>` for a new capability, for example `feature/event-ingestion` or `feature/gift-card-leases`.
  - `fix/<short-description>` for correcting incorrect behavior, for example `fix/orphan-return-resolution`.
  - `test/<short-description>` for a standalone test or harness improvement, for example `test/loyalty-convergence`.
  - `docs/<short-description>` for documentation-only work, for example `docs/architecture-guide`.
  - `chore/<short-description>` for tooling, dependencies, CI, or maintenance, for example `chore/docker-setup`.
- Do not use vague names such as `work`, `changes`, `updates`, `temp`, or `branch-1`. Do not put personal names, timestamps, or long sentences in branch names.
- Keep related TODO subtasks for one cohesive feature on that feature's branch. Do not create a separate branch for every tiny edit. Create a separate branch when the work is independently reviewable, addresses a distinct problem, or can be released/merged independently.
- Before creating a branch, fetch the remote and start from the latest `main`. If `main` has advanced, update the feature branch from it using the repository's agreed merge/rebase policy; do not overwrite other work.

#### Commit rules

- Commit after each meaningful, completed task or subtask that leaves the codebase in a coherent, working state. Examples include a finished event contract, a completed ingestion path, a tested orphan-resolution handler, or a completed gift-card lease operation.
- Push each such commit to its feature branch so the remote repository contains the progress checkpoint. Do not wait until the entire project is finished before pushing.
- Also preserve Aptos's requirement to commit at least every two hours. Prefer meaningful working checkpoints; never create empty, misleading, or knowingly broken commits just to satisfy the clock. If a larger feature takes longer than two hours, split it into smaller independently verifiable subtasks and commit/push each completed subtask.
- Keep commits focused: one logical change per commit. Avoid mixing unrelated refactors, generated files, formatting-only changes, and feature logic in one commit.
- Use short, professional, human-readable imperative commit messages. Do not use `feat:` or other mandatory Conventional Commit prefixes, and avoid long descriptive paragraphs in the subject. Aim for roughly 50 characters or fewer where practical.
- Good examples:
  - `Add POS event contracts`
  - `Handle duplicate event uploads`
  - `Resolve returns after sale arrival`
  - `Protect concurrent gift card spends`
  - `Add business day close tests`
  - `Document projection rebuild flow`
  - `Fix lease reconciliation race`
- Avoid messages such as `feat: implement the complete event ingestion feature with all edge cases`, `updates`, `final code`, `fix`, or `changes`. The subject should say what changed without becoming a mini design document.
- Add a commit body only when the reason or a non-obvious trade-off cannot be understood from the subject and code diff.
- Never commit secrets, `.env` files, local databases, build output, test artifacts, the assessment PDF, or unrelated personal files. Check `git status` and inspect the staged diff before every commit.

#### Push and pull-request workflow

- Push the feature branch after every meaningful completed checkpoint. Use the remote branch with the same name; do not push that work to `main`.
- When a feature or independent fix is complete, push the final branch state and open a pull request into `main` when the Git hosting workflow supports it. The PR should have a short title, a concise summary, linked TODO item(s), relevant tests, and any known limitation.
- Before requesting merge, verify the feature's acceptance criteria and run the applicable checks: formatter, linter, TypeScript typecheck, unit tests, PostgreSQL integration/concurrency tests, relevant harness scenarios, and `docker compose up`/smoke tests when applicable. Do not claim checks passed unless they were actually run.
- Review the complete diff against `main`. Confirm that no unrelated changes, secrets, generated files, accidental assessment material, or unapproved architectural changes are included.
- Merge only after the feature is complete, tests pass, documentation and `TODO.md` are updated, and the candidate has reviewed and approved the change. Use the repository's standard merge method; preserve meaningful commit history.
- After merging, update the local `main` and delete the completed remote/local feature branch when it is no longer needed. Do not delete a branch before confirming the merge succeeded.
- If pull requests are unavailable for the private candidate repository, perform the same checks and review locally, then merge the completed branch into `main` using a normal merge commit.
- Never force-push `main`. Avoid force-pushing published feature branches; if history repair is genuinely necessary, explain the reason and obtain the candidate's approval first.

#### Agent behavior

- At the start of a task, inspect `git status`, the current branch, and the latest remote state. Do not overwrite or discard uncommitted human changes.
- If the working tree contains unrelated changes, leave them untouched and ask before staging or committing them.
- The agent may create branches and prepare commits, but must not merge into `main` without the candidate's explicit approval.
- In the task summary, report the branch name, commit hash/message, remote push result, tests run, and whether the work is awaiting review or has been merged. Never claim a push or merge succeeded unless Git confirms it.

## 5. Formatting, linting, and comments

- Prettier is the only formatter. Do not hand-format inconsistently.
- ESLint must pass. Avoid disabling a rule globally.
- Use meaningful names. Do not shorten names to `e`, `x`, `d`, `tmp` except for tiny local lambdas with obvious meaning.
- Comments explain **why**, invariants, trade-offs, or non-obvious behavior; they should not restate what the next line does.
- Document public interfaces and complex domain policies with concise TSDoc.
- SQL must be readable, parameterized, and formatted. Never interpolate user-provided values into SQL text.
- Explain non-obvious lock order and transaction boundaries in comments near the code and in tests.

## 6. Error handling

- Use typed application/domain errors with stable error codes.
- Do not throw raw strings.
- Do not leak SQL errors, stack traces, credentials, or internal file paths in API responses.
- Map errors to HTTP status codes only in the API adapter.
- Distinguish transient infrastructure failures from permanent business-rule failures.
- Retry only errors that are safe to retry. Every retryable write must have an idempotency identity.
- Never swallow exceptions. Log context, update retry/quarantine state when appropriate, and propagate or return a typed error.
- Do not retry a permanent validation failure forever.

## 7. Database and transaction rules

These rules are mandatory because database correctness is central to P2.

1. Every SQL query uses parameterized placeholders. No SQL string concatenation with user data.
2. All multi-step domain writes use an explicit transaction acquired from one `pg` client. Do not call `pool.query` for individual statements inside a transaction; acquire a client and use it for the entire transaction.
3. Use `try/finally` to release clients and roll back on error. Preserve the original exception if rollback also fails; log rollback failure separately.
4. Never perform HTTP/network I/O while holding database locks or inside a database transaction.
5. Enforce invariants at the database level where possible: primary keys, unique constraints, foreign keys, `CHECK` constraints, and conditional updates.
6. In-process mutexes are not a substitute for cross-replica database coordination.
7. Acquire locks in a consistent order (for example, sorted card IDs, then sale aggregate, then business-day rows) to reduce deadlocks. Document the order.
8. Keep transactions bounded. Batch limits exist to prevent long locks and oversized WAL/rollback work.
9. Use `SELECT ... FOR UPDATE` for aggregate rows that need serialized state transitions. Use `FOR UPDATE SKIP LOCKED` only to claim independent worker jobs, not as a substitute for business-level locking.
10. Use atomic conditional updates for simple balance invariants when they are easier to prove than a read-then-write sequence.
11. Implement bounded retry with jitter for deadlock (`40P01`) and serialization (`40001`) errors, using the same event/batch identity. Do not retry indefinitely.
12. Use a consistent isolation level intentionally. Do not default every operation to `SERIALIZABLE`; use the weakest level that proves the required invariant with locks/constraints.
13. Never mutate or delete accepted `pos_events`, financial postings, gift-card ledger entries, or loyalty operation events. Corrections are new compensating facts.
14. A batch's posting records, read-model deltas, event states, and completion state are committed atomically.
15. No repository method may silently commit its own nested transaction. The application use case owns the transaction boundary and passes a transaction-scoped repository/context to collaborators.

## 8. Event-processing conventions

- Event identity is generated once at the terminal and reused on retry.
- Canonical payload hash is computed after schema validation and normalization.
- Same event ID/same hash is a duplicate; same ID/different hash is a conflict.
- Event arrival order is not causal order. Use explicit `referenceEventId` for returns and voids.
- Do not use timestamps alone to resolve causal dependencies.
- Pending dependency events are durable; never drop them from memory only.
- A handler must be idempotent even if it is called again after a process crash.
- Source events are immutable. Processing state is separate.
- All domain effects created for an event have a unique source-event/effect key.
- A retry must never create a second journal posting, redemption debit, or loyalty increment.
- A batch processing transaction is bounded and publishes all of its projection changes at commit.

## 9. Gift-card conventions

- Every amount is integer minor units and every card has one currency.
- Use stable lease IDs, terminal identity, store identity, fencing epoch, authorization cap, and a signed lease token.
- Maintain the invariant `sum(active unclosed lease caps) <= max(balance,0) + configured max offline overdraft`.
- Online spendable balance is `max(0, balance - active unclosed lease caps)`.
- Do not reclaim an offline lease just because its expiry timestamp passed; require safe closure/fencing or a documented trusted-device expiry assumption.
- Offline redemption event IDs are unique and are created locally before upload.
- Aggregate offline spend under a lease must be <= the authorized amount.
- Reconcile and close a lease transactionally; do not release unused rights before the terminal is fenced from further spending.
- An offline overdraft is a recorded exception, not a silent negative balance.
- Never log raw lease tokens or gift-card secrets.

## 10. Loyalty conventions

- PN-counter components are monotonic and keyed by stable replica ID.
- Each terminal is the sole writer for its own component; local SQLite serializes updates.
- Merge corresponding component values with `max`, never add whole snapshots.
- Persist unique operations for audit; duplicate operation IDs do not change the counter.
- Negative balance means points debt; future earns offset debt first.
- Do not claim PN-counter guarantees no overspending. It guarantees convergence; the chosen negative-balance policy handles conflicting offline burns.

## 11. API conventions

- All routes are under `/api/v1`.
- Validate request path, query, headers and body at the HTTP boundary.
- Keep controllers thin: parse/validate -> call use case -> map result.
- Return stable error code/message/details and correlation ID.
- Use `202 Accepted` for durable batch receipt if asynchronous processing is pending; never imply that `ACCEPTED` means all business effects are already applied.
- Document idempotent retry behavior and conflict behavior.
- Avoid exposing raw event payload fields that contain credentials or sensitive data.
- Use pagination for event/batch history endpoints. Never return an unbounded history result.
- Return monetary amounts as integer minor-unit decimal strings.

## 12. Testing conventions

- Test the invariant, not only the route response.
- Unit tests must cover pure policies: money, business-day cutoff, dependency transitions, gift-card capacity, PN-counter merge, canonical hashing.
- Integration tests must use real PostgreSQL for unique constraints, row locks, `ON CONFLICT`, transaction rollback, and concurrent redemptions.
- Do not use SQLite as a substitute for PostgreSQL concurrency tests. SQLite is only the local POS outbox store.
- At least one test must run the same event concurrently through both API replicas.
- At least one test must kill/restart a worker during a transaction.
- Test same event ID with same payload and different payload separately.
- Use deterministic seeds and fake clocks in tests. Never make tests depend on actual wall-clock timing unless testing the scheduler integration itself.
- Property-test PN-counter commutativity/associativity/idempotency and randomized money aggregation where practical.
- Test exact 02:00 boundary, just-before/just-after, timezone differences, and DST behavior for a DST-observing timezone.
- Test read-model hash against an independent harness oracle, not a second call to the production projection function.
- Every test should clean up its own data or use isolated database schemas/containers.
- No test may silently skip because Docker is unavailable in CI; integration prerequisites must be explicit.

## 13. Logging, observability, and security

- Use structured logs with `requestId`, `batchId`, `eventId`, `terminalId`, `storeId`, and `correlationId` where relevant.
- Never log bearer tokens, signed lease tokens, raw card credentials, or full sensitive customer information.
- Log state transitions and reason codes, not giant event payloads.
- Metrics must include events received/applied, duplicate rate, pending dependency count/age, rejected/quarantined count, worker backlog, batch duration, store-day close lag, active lease commitment, gift-card overdraft amount/alerts, loyalty negative-balance count, projection rebuild duration, snapshot watermark, and read-model hash mismatches.
- Validate terminal-to-store ownership on every upload.
- Use TLS in deployed environments and environment-injected secrets.
- Use least-privilege DB credentials. API and worker roles should have only the required privileges where practical.

## 14. Performance and scale rules

- Measure before optimizing. The assessment's baseline is 100,000 events plus 50 reporting reads/second.
- Use bulk inserts for batch ingestion when correct duplicate handling is preserved.
- Keep database connection pools bounded; do not create a new pool per request.
- Index actual lookup/filter columns and inspect query plans for slow queries.
- Avoid N+1 query patterns in batch processors.
- Use bounded work queues and backpressure.
- Process independent stores/cards/customers in parallel, but serialize updates to the same aggregate.
- Keep projection reads on indexed materialized tables; do not scan raw event history per dashboard request.
- Partition event history only after validating uniqueness strategy and measuring volume. A global event identity must remain enforceable across partitions.
- Snapshots are a replay optimization, not a replacement for the event/posting history.

## 15. AI coding-agent workflow

For every task:

1. Read the task and relevant sections of all five context files.
2. Inspect the existing codebase before proposing a new file or abstraction.
3. State the planned minimal change and the invariant it protects.
4. Implement only that task.
5. Add or update focused tests.
6. Run format, lint, typecheck, unit tests, and relevant integration tests.
7. Inspect the diff for unrelated changes, generated files, secrets, weak types, hidden behavior changes, and violations of locked decisions.
8. Update `TODO.md` only after acceptance criteria pass.
9. If new facts change a decision, propose an ADR; do not silently rewrite `DECISIONS.md`.
10. Summarize changed files, important logic, tests run, test results, known limitations, and what the candidate should understand before accepting the work.

If a task is too large, split it into smaller tasks in `TODO.md` rather than implementing a broad bundle. Do not create speculative features that are not needed for the current TODO item.

## 16. Definition of “done” for a code change

A task is done only if:

- The task's acceptance criteria are satisfied.
- Code follows layer boundaries and naming conventions.
- Relevant tests exist and pass.
- TypeScript, lint and formatting checks pass.
- No financial values use floating point.
- No secret or private assessment material was committed to an external/public location.
- The TODO item is updated with evidence (test command/result or a concise verification note).
- The candidate receives a clear explanation of what changed and why.
