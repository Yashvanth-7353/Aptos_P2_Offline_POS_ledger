# IMPLEMENTATION_LOG.md — Actual Implementation Record

> **Purpose of this file:** This is the implementation-level technical reference for the Aptos P2 project. It records what has *actually* been built, how it works internally, and what state the repository is in. It is not a roadmap and not a progress summary. A reader who has never seen this project should be able to understand the built system from this document plus the source code.
>
> **Maintenance rule:** Update this file after every meaningfully completed TODO task or independent subtask. Record the implementation as it exists in the codebase, never an intention. Never claim functionality, endpoints, tables, or tests exist before they are implemented and verified.

**Project:** Aptos P2 — Offline-First POS Ledger with Gift-Card Protection
**Architecture (locked):** Modular monolith in TypeScript; two stateless Fastify API replicas; PostgreSQL-backed worker; SQLite-backed POS terminal simulator; immutable event log; CQRS-style projections.
**Related project documents:**

| Document | Responsibility | Authority |
|---|---|---|
| `PROJECT.md` | What we are building and why (product requirements, Aptos scope) | Authoritative on behaviour |
| `STACK.md` | Locked stack, schema contracts, API contracts, transaction rules | Authoritative on technical contracts |
| `CONVENTIONS.md` | How code, tests, commits, and branches must be written | Authoritative on process/quality |
| `DECISIONS.md` | Why architectural decisions were made (ADRs) | Authoritative on locked decisions |
| `TODO.md` | What is implemented next, with acceptance criteria | Authoritative on task order |
| `IMPLEMENTATION_LOG.md` | What is actually implemented and how it works | This file — descriptive, not prescriptive |

**Status legend used in this document:** `IMPLEMENTED` (in the codebase and verified) · `PARTIAL` (some parts exist, acceptance criteria not met) · `PLANNED` (described in project documents only, no code) · `BLOCKED` (cannot proceed without a human decision).

---

## CURRENT STATUS BANNER

**Product implementation has not started.** The repository contains the five project-context documents, this log, the repository ignore policy, and the Node/npm runtime pin. There is no application code, no TypeScript configuration, no dependency, no database, no migration, no API server, no worker, no simulator, and no test yet. Nothing in this application can be started or executed.

**Phase 0 tooling tasks T001 (repository privacy and ignore policy) and T002 (Node 24 / npm pin) are complete and verified.** `package.json` and `package-lock.json` exist but declare no dependencies and no scripts; they record the package identity, the supported Node range, and the package-manager pin only.

---

## A. Current application status

### A.1 Snapshot

| Item | State |
|---|---|
| Current development phase | Phase 0 — Repository and developer tooling |
| Completed TODO task IDs | T001, T002 |
| Current task ID | None in progress. Next task is **T003** — Configure strict TypeScript |
| Remaining major tasks | T003–T104 (Phases 0–12 of `TODO.md`) |
| Application run status | Not runnable. No runtime code exists. |
| Test status | No test framework installed, zero tests defined, zero tests executed. |
| Database status | None. No PostgreSQL instance configured for the project, no migration files. |
| Version control | `main` at `f549777 Initial setup`; Phase 0 work is on branch `chore/project-setup`, pushed to `origin/chore/project-setup`. Not merged into `main`. |
| Known blockers | None for Phase 0. The assessment deadline remains unconfirmed (a human decision; see Section I.1). |

### A.2 Implemented features

1. **Repository ignore policy** (`.gitignore`) — prevents secrets, local SQLite databases, dependency folders, build output, coverage, logs, Docker volumes, and generated artifacts from being committed. Verified path-by-path (see Section G).
2. **This implementation log** — the living technical record required by the project instructions.
3. **Node/npm runtime pin** (`.nvmrc`, `package.json`, `package-lock.json`) — records the supported Node 24 range, pins npm `12.0.2`, and commits a dependency graph that `npm ci` installs reproducibly. No dependencies or scripts are declared yet.
4. **Private repository visibility** — confirmed by the owner; unauthenticated GitHub API access to the repository now returns `404`, the expected response for a private repository.

No product feature exists yet.

### A.3 Partially implemented features

| Feature | What exists | What is missing |
|---|---|---|
| None | — | — |

Every Phase 0 task that has been started (T001, T002) is complete; nothing is half-implemented.

### A.4 Not yet implemented

Everything the product requires: POS terminal simulator with durable SQLite outbox, batch ingestion API, duplicate/conflict idempotency, event processing worker, sale/return/void aggregates and dependency resolution, business-day close and late adjustments, immutable financial postings, store-day totals projection, online gift-card redemption, offline gift-card leases/escrow and reconciliation, loyalty PN-counter and debt policy, projection rebuild/hashing/snapshots, the assessment harness, the optional explorer, Docker Compose orchestration, `README.md`, and `DESIGN.md`.

### A.5 Current execution reality

There is no build, no dev server, no worker, no database, and no test command. Section J lists exactly what can be executed today, which is limited to Git, environment inspection, and npm lockfile operations.

---

## B. Actual system architecture

### B.1 What physically exists in the repository now

```text
Aptos/P2
├── .git/                     (repository metadata)
├── .freebuff/                Desktop tooling marker (ignored, not committed)
├── .gitignore                Ignore policy — IMPLEMENTED
├── .nvmrc                    Node 24 pin — IMPLEMENTED
├── CONVENTIONS.md            Project document
├── DECISIONS.md              Project document
├── IMPLEMENTATION_LOG.md     This file — IMPLEMENTED (living document)
├── PROJECT.md                Project document
├── STACK.md                  Project document
├── TODO.md                   Project document
├── package.json              npm manifest: identity, engines, packageManager — IMPLEMENTED
└── package-lock.json         Lockfile v3, zero dependencies — IMPLEMENTED (generated)
```

The non-document files are tooling only: they configure what may be committed and pin the Node/npm toolchain. There are no modules, layers, processes, or data flows in code yet, so any architecture diagram showing running components would be false and this section stops here.

### B.2 Planned architecture (NOT implemented — reference only)

> **Everything in this subsection is PLANNED.** It is reproduced from `STACK.md` and `DECISIONS.md` so the intended shape is visible, and it must be replaced by verified descriptions as each component is built. Do not treat any node below as existing.

**Process topology (planned):**

```mermaid
flowchart LR
  subgraph Edge["Terminal edge (planned)"]
    SIM["pos-simulator<br/>SQLite local transaction + outbox"]
  end
  subgraph ApiTier["API tier (planned)"]
    A["api-a :3001<br/>stateless Fastify"]
    B["api-b :3002<br/>stateless Fastify"]
  end
  W["worker (planned)<br/>batch processor, dependency resolver,<br/>day-close scheduler, projection rebuild"]
  PG[("PostgreSQL 18 (planned)<br/>single authoritative store")]

  SIM -- "HTTPS JSON batches (planned)" --> A
  SIM -- "HTTPS JSON batches (planned)" --> B
  A --> PG
  B --> PG
  W --> PG
```

**Layer dependency direction (planned, per `STACK.md` §3):**

```mermaid
flowchart TB
  BOOT["bootstrap — composition root"] --> API["api — HTTP adapters (Fastify)"]
  BOOT --> APP["application — use cases"]
  BOOT --> INF["infrastructure — pg / SQLite / crypto / clock"]
  API --> APP
  APP --> DOM["domain — entities, policies, value objects"]
  INF -. "implements ports declared by" .-> APP
  INF -. "implements ports declared by" .-> DOM
  DOM -. "must not import" .-> INF
  DOM -. "must not import" .-> API
```

**Planned ingestion flow (PLANNED):** terminal authenticates with a bearer credential → batch envelope validated completely before any write → per-event schema validation and canonical payload hashing → one transaction inserts batch identity, new `pos_events`, and initial `event_processing_state` rows → duplicate/conflict classification by event ID plus payload hash → commit → durable acceptance response.

**Planned processing flow (PLANNED):** worker claims an `ACCEPTED` batch with `FOR UPDATE SKIP LOCKED` → one bounded transaction applies eligible domain effects → sale aggregates, dependency parking, financial postings, store-day projection deltas, event states, and batch status all commit together → readers see the previous committed state or the whole new state, never a partial batch.

**Planned transaction boundaries (PLANNED):**

| Boundary | Contents | Reason |
|---|---|---|
| Batch acceptance | batch row + event rows + processing-state rows | A batch is durably accepted all-or-nothing |
| Batch processing | postings + projection deltas + event states + batch status | No partially applied batch is ever visible |
| Gift-card lease issue | card row lock + lease row | Global escrow inequality must hold at all times |
| Online redemption | card row lock + redemption row + ledger entry + balance update | Exactly one of two concurrent debits succeeds |
| Lease reconciliation | card + lease locks + debits + lease close | Debits applied once, unused authority released only after fencing |
| Day close | business-day row lock + status transition + close record | Posting and closing serialize on the same row |

**Planned consistency and recovery guarantees (PLANNED):** uniqueness constraints are the cross-replica idempotency mechanism (never in-process memory); a crash before commit rolls the transaction back and the batch becomes claimable again; accepted events, postings, ledger entries, and loyalty operations are immutable; read models are disposable projections rebuilt from immutable facts.

These planned items are **not verified** in any way, because none of the code exists.

---

## C. Detailed feature implementation records

### C.1 T001 — Repository privacy boundary and ignore policy

**Status:** IMPLEMENTED and verified. Ignore policy in place; repository is private; checkpoint pushed to `origin/chore/project-setup`.

#### 1. Feature name and purpose

Repository hygiene and privacy boundary: ensure no secret, machine-local, or generated file can be committed, and ensure the assessment material is not publicly published.

#### 2. Related Aptos requirement

Supported indirectly. `PROJECT.md` §10 requires the work to be kept private and the submission to contain no secrets; Aptos's coding guidelines forbid sharing the problem statement or solution publicly. `CONVENTIONS.md` §1 rule 6 and §4 forbid committing secrets, `.env`, local databases, build output, and test artifacts, and forbid pushing the solution to a public repository.

#### 3. Business/engineering problem being solved

Two risks: (a) accidentally committing credentials or local state — `.env` files, SQLite terminal databases, PostgreSQL volumes, coverage/`dist` output — which would leak secrets and make history hard to audit; (b) publishing the confidential assessment material. Both are cheap to prevent with an explicit ignore policy and a visibility check.

#### 4. Files created or modified

| File | Change |
|---|---|
| `.gitignore` | Created. Grouped ignore policy with comments explaining each group. |
| `IMPLEMENTATION_LOG.md` | Created (this document). |
| `TODO.md` | T001 status updated to blocked with the privacy evidence (see Section H for the exact commit). |

No application files were created.

#### 5. Responsibility of each part

`.gitignore` is the single repository-wide policy: it is the only mechanism that decides what can enter history. The rules are grouped so a reviewer can audit intent:

| Group | Patterns | Why |
|---|---|---|
| Environment and credentials | `.env`, `.env.*`, `!.env.example`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `secrets/` | Real values never enter Git; `.env.example` is explicitly re-included because it holds only safe local defaults required by `STACK.md` §10 |
| Dependencies | `node_modules/`, `.npm/`, `.pnpm-store/`, `.yarn/` | Reproducible from the committed lockfile only |
| Build output | `dist/`, `build/`, `out/`, `*.tsbuildinfo` | Generated by the compiler; `STACK.md` forbids committing it |
| Test/coverage artifacts | `coverage/`, `.nyc_output/`, `*.lcov`, `junit.xml`, `test-results/`, `vitest-report/`, `reports/` | Machine-generated results, not sources |
| Logs | `logs/`, `*.log`, `npm-debug.log*` | May contain identifiers or payload fragments |
| Local databases | `*.sqlite`, `*.sqlite3`, `*.sqlite-journal`, `*.sqlite-wal`, `*.sqlite-shm`, `*.db`, plus their journal/WAL/SHM siblings, `pos-simulator/data/`, `pos-simulator/leases/` | The POS simulator's SQLite file is per-machine state, and its WAL/SHM files must never be split from it |
| Docker volumes | `pgdata/`, `postgres-data/`, `docker-volumes/` | Bind-mounted database data is local state |
| Harness output | `harness/output/`, `harness/tmp/`, `tmp/`, `.tmp/`, `*.csv.gz` | Generated fixtures/dumps stay out of history; the harness *code* stays tracked |
| Tooling/OS noise | `.freebuff/`, `.DS_Store`, `Thumbs.db`, `.idea/`, `.vscode/`, `*.swp` | Local editor and Desktop-project markers, not project content |

#### 6. Complete execution flow

There is no runtime flow. The policy acts at two points: `git add` (an ignored path is not staged unless forced) and `git status` (ignored paths are not reported as untracked). Verification uses `git check-ignore -v --no-index <path>` per representative path, which prints the exact `.gitignore` line responsible. `--no-index` is used so the check tests the patterns rather than only paths that happen to exist.

#### 7. Business rules and validation logic

- Anything a human could reasonably consider a secret or local state must be ignored.
- `.env.example` must remain tracked; therefore `!.env.example` follows `.env.*` (later rules win in Git).
- Ignored patterns must not shadow directories the project will genuinely need. A bare `data/` rule was deliberately **not** used because a future source directory could be named `data/`; instead `pos-simulator/data/` is targeted.
- A repo-wide keyword scan for credential-shaped strings was run over tracked files so the policy is not the only defence.

#### 8. Database operations

None. No database exists.

#### 9. Transaction boundaries

None in code. Git commits are the only atomic unit of change, and each commit here is a single logical change.

#### 10. Concurrency handling

Not applicable. No concurrent execution exists.

#### 11. Error handling and failure recovery

Not applicable. The relevant failure mode is process: if a secret were committed, the recovery would be history rewriting with explicit human approval, not a silent amend. No secret was committed.

#### 12. Important edge cases

| Edge case | Handling |
|---|---|
| `.env.example` matching `.env.*` | Negated with `!.env.example`; verified it is **not** ignored |
| SQLite WAL/SHM/journal companions | Explicit patterns for `-wal`, `-shm`, `-journal` so a checkpointed journal is never committed without its database |
| Case-insensitive filesystems (Windows, default macOS) | A file named `.ENV` would also be ignored on those filesystems because Git's matching is case-insensitive there; on Linux it would not. This is a known platform difference, not a defect for this repository |
| Fresh checkout on another machine | `node_modules/` and `dist/` are absent by design and must be recreated from the lockfile (once T002 adds it) |
| Reports that should be committed (Task T102) | `reports/` is ignored as generated output; the acceptance report must therefore live somewhere intentionally tracked (for example `docs/`), which the T102 record will state |
| `.freebuff/` project marker | Ignored; it is Desktop tooling state and its own nested `.gitignore` also excludes it |

#### 13. APIs or interfaces involved

None.

#### 14. Tests written and what they verify

No automated test framework exists yet (that is T005), so T001 was verified with explicit shell checks rather than unit tests. Section G records the exact commands and their actual output. This is consistent with `CONVENTIONS.md` §16: the TODO item is updated with a verification note, not a fabricated test result.

#### 15. Actual results

- 15 of 15 representative paths resolved to the intended rule; `.env.example` correctly **not ignored**.
- `git status --short` showed exactly one untracked file (`.gitignore`) before the commit — no generated files, no secrets.
- Tracked file set was the five project documents only.
- Repository visibility check initially returned `"private": false`, `"visibility": "public"` — **the privacy criterion failed** at that moment. After the owner changed visibility, the unauthenticated API check returns `404`, the expected response for a private repository.

#### 16. Architectural decisions and reasons

- **Plain `.gitignore` instead of a tool-generated one:** explicit, reviewable groups with reasons, so a reviewer can see *why* each pattern exists.
- **Ignore by directory, not by broad glob, for project data:** avoids accidentally hiding future source files.
- **Use `git check-ignore -v --no-index` as the verification mechanism:** it proves the rule and the responsible line rather than relying on "it looks ignored".
- **Do not push while the repository is public:** `CONVENTIONS.md` §1 rule 6 and §4.1 forbid pushing the solution to a public repository. The checkpoint was therefore held locally until the owner changed visibility; it was pushed afterwards. The public window that existed before that change is recorded in Section I.1 as an owner-assessed risk.

### C.2 T002 — Node.js runtime and npm package-manager pin

**Status:** IMPLEMENTED and verified.

#### 1. Feature name and purpose

Pin the supported Node.js runtime and npm package manager, and create the npm manifest plus committed lockfile that every later task builds on.

#### 2. Related Aptos requirement

`STACK.md` §1.1 requires Node.js 24 LTS, an `.nvmrc` containing `24`, npm with a committed `package-lock.json`, and `npm ci` in CI and Docker builds. ADR-002's consequences require pinning Node 24 and resolving exact package versions once.

#### 3. Engineering problem being solved

Without a pinned runtime and lockfile, a reviewer or container could build on a different Node line (Node 26 was explicitly rejected in ADR-002) or resolve a different dependency graph, so behaviour and test results would not be reproducible. The lockfile is also the exact input Docker images install from with `npm ci`.

#### 4. Files created or modified

| File | Change |
|---|---|
| `.nvmrc` | New. Contains `24`. |
| `package.json` | New. Package identity, `private: true`, `license: UNLICENSED`, `engines.node`, `packageManager`. |
| `package-lock.json` | New, generated by npm. `lockfileVersion: 3`, root package only, no dependencies. |

No source file, dependency, or script was added; those belong to T003–T005.

#### 5. Responsibility of each file

- `.nvmrc` is the single version-manager input (`nvm use`, `fnm use`), so a human checkout selects Node 24 without reading documentation.
- `package.json` declares the package identity (`aptos-p2-pos-ledger`), `private: true` so an accidental `npm publish` cannot push assessment code to a registry, `license: UNLICENSED`, the supported runtime `>=24.0.0 <25.0.0`, and the package-manager pin `npm@12.0.2`.
- `package-lock.json` records the resolved dependency graph that `npm ci` installs. Today it describes only the root package, so it is small and reviewable; it grows when T003+ add dependencies.

#### 6. Complete execution flow

1. `npm install --package-lock-only --no-audit --no-fund` reads `package.json`, resolves the graph (currently empty), and writes `package-lock.json` **without** creating `node_modules`.
2. `npm ci` later reads only the lockfile and installs exactly that graph; it fails if `package.json` and the lockfile disagree, which is how drift is caught.
3. Future Docker/CI builds use `npm ci` per `STACK.md` §1.3.

#### 7. Business rules and validation logic

- The supported runtime is expressed twice on purpose: `.nvmrc` for humans/tooling, `engines.node` for npm. They must stay consistent.
- The lockfile must be committed and never hand-edited.
- No dependency may be added without an explicit job (`STACK.md` §1.4).

#### 8. Database operations

None.

#### 9. Transaction boundaries

None. The only atomic unit here is the Git commit.

#### 10. Concurrency handling

Not applicable; no concurrent execution exists.

#### 11. Error handling and failure recovery

If the lockfile is absent or out of sync, `npm ci` fails with a clear error instead of resolving a new graph. If the runtime is outside `engines`, npm warns by default; `engine-strict` is deliberately not enabled at this stage because it would be configured together with the environment validation in T007.

#### 12. Important edge cases

| Edge case | Handling |
|---|---|
| `npm init -y` default manifest | Avoided: defaults such as `main: index.js`, a placeholder failing `test` script, and an `ISC` license would all need immediate deletion and would misdescribe an unbuilt project |
| `node_modules` created by `npm ci` | Directory is empty and matched by the committed `node_modules/` ignore rule; it is never committed |
| Trailing newline in `.nvmrc` | Harmless; version managers trim it |
| npm prints machine-level config warnings | Warnings name `python`/`msvs_version` from the user's global npmrc; they are unrelated to this project and do not affect the lockfile |
| Node 26 accidentally used | `engines.node` documents the supported range; Docker images will pin Node 24 (T101/ADR-002) |

#### 13. APIs or interfaces involved

None. The manifest is a build-time contract, not a runtime interface.

#### 14. Tests written and what they verify

No test framework exists (T005), so verification is shell-based and recorded in Section G.4. Nothing is claimed as an automated test.

#### 15. Actual results

Recorded with commands and output in Section G.4: `node --version` returned `v24.19.0`; `npm --version` returned `12.0.2`; `.nvmrc` contains `24`; the lockfile was generated as `lockfileVersion: 3` with no dependencies; `npm ci` exited 0.

#### 16. Architectural decisions and reasons

- **Deliberate manifest instead of `npm init -y`:** the generated defaults would misdescribe the project and immediately need removal; a 12-line reviewed file is clearer.
- **`engines` + `packageManager` instead of Volta or `.tool-versions`:** both fields are npm-native, need no extra tool, and are visible to a reviewer reading only `package.json`.
- **No `"type": "module"` yet:** the module system is decided together with `tsconfig.json` in T003, including the emitted module format; adding it now would pre-empt that decision.
- **`--package-lock-only`:** produces the committed lockfile without creating `node_modules`, keeping the working tree clean and the commit free of installed trees.

---

## D. Database implementation

### D.1 Current state

There is **no database implementation**: no PostgreSQL service, no migration runner, no migration files, no schema, no seed data, and no queries. Nothing in `STACK.md` §5 has been created.

### D.2 Planned schema inventory (NOT created)

The following tables are specified in `STACK.md` §5 and do not exist. This table exists so that the schema section is not silently empty, and each row will move to an IMPLEMENTED subsection with its real DDL once its migration lands.

| Planned table | Purpose | TODO | Status |
|---|---|---|---|
| `stores`, `terminals` | Store timezone/cutoff/currency; terminal identity and token hash | T012 | NOT CREATED |
| `ingestion_batches` | Batch envelope identity, payload hash, status lifecycle | T013 | NOT CREATED |
| `pos_events` | Immutable accepted POS event log | T013 | NOT CREATED |
| `event_processing_state` | Mutable lifecycle per event | T014 | NOT CREATED |
| `event_dependencies` | Durable return/void → sale prerequisites | T014 | NOT CREATED |
| `sale_aggregates`, `sale_line_aggregates` | Sale state, cumulative returns, void flags | T015 | NOT CREATED |
| `financial_postings` | Immutable signed financial effects | T016 | NOT CREATED |
| `business_days`, `business_day_close_records` | Open/CLOSING/CLOSED day state and immutable close reports | T016 | NOT CREATED |
| `projection_generations`, `active_projection_generation`, `store_day_totals` | Read-model generations and totals | T017 | NOT CREATED |
| `projection_partition_offsets`, `projection_snapshots` | Committed per-store sequence watermarks and snapshots | T017 | NOT CREATED |
| `gift_cards`, `gift_card_leases`, `gift_card_redemptions`, `gift_card_ledger_entries` | Card balances, escrowed offline authority, redemptions, immutable card ledger | T018 | NOT CREATED |
| `loyalty_operations`, `loyalty_counter_components`, `loyalty_balances` | PN-counter operations, per-replica components, merged balances | T019 | NOT CREATED |

### D.3 Migration history

None. The migration approach is not yet chosen concretely; `STACK.md` §1.1 prefers versioned plain SQL files with a small tested runner, and the choice will be recorded here when T011 implements it.

### D.4 Transactional invariants to be implemented (none active yet)

`R <= max(B,0) + L` for gift-card leases, one effect per event identity, one void per sale, `returned <= sold`, closed-day immutability, and totals equal to the aggregation of postings. Each invariant will be documented here with the exact constraint or lock that enforces it once implemented.

---

## E. API documentation

### E.1 Implemented endpoints

**None.** No HTTP server exists; there is nothing to call.

### E.2 Planned endpoints (NOT implemented)

Specified in `STACK.md` §6; listed so the contract is discoverable and its absence is explicit.

| Method and path | Purpose | TODO | Status |
|---|---|---|---|
| `POST /api/v1/pos/events/batch` | Durable batch acceptance | T032–T037 | NOT IMPLEMENTED |
| `GET /api/v1/pos/batches/:batchId` | Batch status and counts | T038 | NOT IMPLEMENTED |
| `GET /api/v1/pos/events/:eventId` | Immutable event inspection | T039 | NOT IMPLEMENTED |
| `GET /api/v1/stores/:storeId/daily-totals` | Store-day totals from active generation | T059 | NOT IMPLEMENTED |
| `GET /api/v1/stores/:storeId/adjustments` | Late adjustments with original day links | T060 | NOT IMPLEMENTED |
| `POST /api/v1/gift-cards/:cardId/leases` | Issue bounded offline lease | T064/T065 | NOT IMPLEMENTED |
| `POST /api/v1/gift-cards/:cardId/redeem` | Exact online redemption | T062/T063 | NOT IMPLEMENTED |
| `POST /api/v1/gift-card-leases/:leaseId/reconcile` | Lease reconciliation and safe close | T067 | NOT IMPLEMENTED |
| `GET /api/v1/gift-cards/:cardId` | Card balance, commitments, exposure | Phase 8 | NOT IMPLEMENTED |
| `GET /api/v1/loyalty/:customerId` | Loyalty totals, balance, debt flag | T072/T073 | NOT IMPLEMENTED |
| `POST/GET /api/v1/admin/projections/rebuild` | Shadow rebuild start and status | T076–T078 | NOT IMPLEMENTED |
| `GET /health/live`, `GET /health/ready` | Liveness and readiness | T032 | NOT IMPLEMENTED |

---

## F. Important business logic

### F.1 Status of every P2 domain

No P2 business domain is implemented. Recording them individually prevents the false impression that "architecture is designed" equals "logic exists".

| Domain | Required behaviour (summary) | Status |
|---|---|---|
| POS event ingestion | Validate batches, persist immutable events, classify duplicates/conflicts | NOT IMPLEMENTED |
| Duplicate detection and idempotency | Same event ID + hash = no second effect; different hash = conflict | NOT IMPLEMENTED |
| Sale processing | Sale aggregate and line identities, idempotent creation | NOT IMPLEMENTED |
| Return processing | Cumulative quantity/amount caps, compensating posting | NOT IMPLEMENTED |
| Void processing | Single void per sale; zero net effect or one reversal | NOT IMPLEMENTED |
| Orphan dependency resolution | Durable parking, deterministic resolution when the sale arrives | NOT IMPLEMENTED |
| Business-day calculation and closing | 02:00 local half-open interval, coordinated OPEN→CLOSING→CLOSED | NOT IMPLEMENTED |
| Late-event adjustments | Closed original day posts to next open day as adjustment | NOT IMPLEMENTED |
| Financial journal postings | Immutable signed postings with original/posting day | NOT IMPLEMENTED |
| Online gift-card redemption | Exact debit under card lock, lease-encumbered funds excluded | NOT IMPLEMENTED |
| Offline gift-card escrow | `R <= max(B,0) + L`, per-lease caps, signed lease tokens | NOT IMPLEMENTED |
| Gift-card reconciliation | Fence, validate, debit once, close, release unused authority | NOT IMPLEMENTED |
| Overspend flagging | Negative reconciled balance flagged and reported | NOT IMPLEMENTED |
| Loyalty earning and burning | Unique operations, cumulative per-replica components | NOT IMPLEMENTED |
| PN-counter merging | Component-wise max; convergent under any order | NOT IMPLEMENTED |
| Negative-balance policy | Debt offset before new points become spendable | NOT IMPLEMENTED |
| Read-model projections | Totals derived from postings only | NOT IMPLEMENTED |
| Deterministic rebuilds | Canonical row ordering and SHA-256 over business columns | NOT IMPLEMENTED |
| Snapshots and recovery | Watermark-based snapshot plus tail replay | NOT IMPLEMENTED |

### F.2 Documentation contract for each domain

When a domain is implemented, this section will state: the exact state transitions, the invariant(s) and where they are enforced (constraint, lock, or pure function), the transaction boundary, the idempotency key, the concurrency behaviour, and the failure handling. No entry will be left as a bare reference to a class name.

---

## G. Testing and verification history

### G.1 Test infrastructure

None. Vitest is planned in T005. There are no unit, integration, concurrency, replay, or failure tests.

### G.2 T001 verification (executed 2026-12-04 on the development machine)

| # | Check | Command | Expected | Actual | Result |
|---|---|---|---|---|---|
| 1 | Repository visibility | `curl -s https://api.github.com/repos/Yashvanth-7353/Aptos_P2_Offline_POS_ledger` | `"private": true` | `"private": false`, `"visibility": "public"` | **FAIL** |
| 2 | Ignore rules per representative path | `git check-ignore -v --no-index <path>` for 15 paths | each path matched by intended rule | 15/15 matched; `.env.example` correctly **not** ignored | PASS |
| 3 | Working tree contents | `git status --short` | only intended new files | one untracked `.gitignore` (before commit) | PASS |
| 4 | Tracked file inventory | `git ls-files` | no secrets, no generated files | five project documents only | PASS |
| 5 | Credential-shaped string scan | `git grep -nIiE '(password|secret|api[_-]?key|bearer \|token\|PRIVATE KEY)'` over tracked files | no real credential values | only documentation prose about secrets/tokens | PASS |
| 6 | `.env.example` stays trackable | `git check-ignore -v --no-index .env.example` | not ignored | reported the negation line, not ignored | PASS |

### G.3 Failures and resolutions

| Failure | Cause | Resolution |
|---|---|---|
| Check 1 (repository private) | The GitHub repository `Yashvanth-7353/Aptos_P2_Offline_POS_ledger` was public | **Resolved by the owner on 2026-12-04.** Visibility was changed to private; the unauthenticated GitHub API now returns `404` (expected for a private repository), and the branch was pushed. |

### G.4 T002 verification (executed 2026-12-04 on the development machine)

| # | Check | Command | Expected | Actual | Result |
|---|---|---|---|---|---|
| 1 | Runtime version | `node --version` | Node 24.x | `v24.19.0` | PASS |
| 2 | Package-manager version | `npm --version` | matches the recorded pin | `12.0.2` | PASS |
| 3 | `.nvmrc` content | `cat .nvmrc` | `24` | `24` | PASS |
| 4 | Lockfile generation | `npm install --package-lock-only --no-audit --no-fund` | lockfile written, no `node_modules` | `up to date in 15s`; `package-lock.json` with `lockfileVersion: 3`, no dependencies | PASS |
| 5 | Lockfile installable | `npm ci --no-audit --no-fund` | exit 0 from the committed lockfile | exit 0, `up to date in 574ms` | PASS |
| 6 | Manifest fields | inspection of `package.json` | name, private, engines, packageManager | all present; no dependencies, no scripts | PASS |
| 7 | Working tree | `git status --short` | only intended new files | `.nvmrc`, `package.json`, `package-lock.json` untracked, nothing else | PASS |

No test was skipped silently, and no check is reported as passing that did not run.

---

## H. Git development history

| Milestone | Branch | Commit | Files | Merged to `main` |
|---|---|---|---|---|
| Initial project documents | `main` | `f549777 Initial setup` | `PROJECT.md`, `STACK.md`, `CONVENTIONS.md`, `DECISIONS.md`, `TODO.md` | Yes (initial commit) |
| T001 ignore policy and implementation log | `chore/project-setup` | `c39f42b Add ignore rules and implementation log` | `.gitignore`, `IMPLEMENTATION_LOG.md` | **No** — awaiting privacy fix and review |
| T001 status and blocker record | `chore/project-setup` | `aab9313 Record T001 status and privacy blocker` | `TODO.md`, `IMPLEMENTATION_LOG.md` | **No** — awaiting human review |
| T002 Node/npm pin | `chore/project-setup` | `Pin Node 24 and initialise npm` (see `git log --oneline -4`) | `.nvmrc`, `package.json`, `package-lock.json` | **No** — awaiting human review |
| T001/T002 verification records | `chore/project-setup` | the checkpoint containing this table (subject: `Record T001 and T002 verification`) | `TODO.md`, `IMPLEMENTATION_LOG.md` | **No** — awaiting human review |

Push status: branch `chore/project-setup` is pushed to `origin/chore/project-setup` after the owner made the repository private (verified with `git status -sb` and `git ls-remote`). No force-push was used.

`main` has advanced only by the initial documentation commit. No merge into `main` has occurred, and none will occur without explicit human approval. The Phase 0 branch awaits the owner's review and merge approval.

---

## I. Known limitations and technical debt

### I.1 Blocking issues

1. **Assessment deadline unconfirmed.** The candidate guidelines state a 2026-11-28 deadline while the working date is 2026-12-04 (`TODO.md` blocker, `PROJECT.md` §10). This is a human decision; it does not block implementation but affects planning.

**Resolved risk (owner-assessed):** the GitHub repository was public until 2026-12-04, so the project documents were readable without authentication during that window. The owner has since made it private. No secret or credential was ever committed (verified by scan). Whether that window needs to be raised with Aptos is the owner's decision, not an engineering fix.

### I.2 Intentional scope decisions (from locked ADRs, not defects)

- No Kafka/Redis, no ORM, no microservices, no general ledger, no tax/tender engine (ADR-011, ADR-013, ADR-018).
- Gift-card `$25` interpreted as a per-card aggregate offline overdraft budget plus a per-lease cap of `$25` in the worked example (ADR-015); documented assumption, awaiting any Aptos clarification.
- UI is optional and must not delay correctness (ADR-020).

### I.3 Technical debt and gaps

| Item | Kind | Note |
|---|---|---|
| No `.env.example` | Gap | Arrives with T007; the ignore rule that re-includes it already exists |
| No dependencies or scripts yet | Intentional | First dependencies arrive with T003 (TypeScript) and T004/T005 (ESLint, Vitest); the manifest stays minimal so each addition is visible in review |
| No test runner, so T001 verification is shell-based | Debt | Acceptable for tooling tasks; T005 introduces automated checks |
| `reports/` ignored wholesale | Design choice | T102 must place its committed acceptance report in a tracked path (`docs/`) |
| No CI pipeline | Gap | Manual checks only; not yet in `TODO.md` |
| Public repository history contains the project documents | Risk | Even after switching to private, treat the earlier public exposure as a privacy event to be assessed by the owner |

---

## J. Current execution instructions

Only verified commands are listed. Nothing else can be run because no application exists.

### J.1 Verified environment (checked on the development machine, 2026-12-04)

| Tool | Verified output | Command |
|---|---|---|
| Node.js | `v24.19.0` | `node --version` |
| npm | `12.0.2` | `npm --version` |
| Docker | `29.7.2` | `docker --version` |
| Git | repository initialised, remote = `origin` | `git remote -v` |

`STACK.md` requires Node 24. `.nvmrc` pins `24`; `package.json` declares `engines.node ">=24.0.0 <25.0.0"` and `packageManager "npm@12.0.2"`; the installed runtime `v24.19.0` satisfies them. npm emits warnings about machine-level npmrc keys (`python`, `msvs_version`) that belong to the developer's global npm config, not this project.

### J.2 Repository commands (verified)

```bash
# current branch and working tree
git branch --show-current
git status --short

# confirm an ignore rule and the responsible line
git check-ignore -v --no-index .env
git check-ignore -v --no-index .env.example

# tracked file inventory
git ls-files

# regenerate the lockfile from package.json without installing packages
npm install --package-lock-only --no-audit --no-fund

# install exactly what the committed lockfile specifies (used by Docker/CI)
npm ci --no-audit --no-fund
```

### J.3 Not yet available

Application start, migrations, seeding, tests, POS simulator, harness, projection rebuild, and reporting do not exist. Do not document or guess their commands until they are implemented and actually executed.

---

## K. Concept reference (definitions used throughout this project)

These terms are used in the project documents and above; they are defined here once so every later record can reference the concept precisely.

- **Idempotency** — repeating an operation with the same identity produces no additional effect. Here the identity is the terminal-generated `event_id` plus a canonical payload hash, enforced by database uniqueness; HTTP delivery is only at-least-once.
- **Exactly-once effects vs exactly-once delivery** — the network may deliver a batch more than once, but each accepted event must produce at most one committed domain effect (ADR-006).
- **Canonical hashing** — hashing a deterministic serialization (stable key order) so that the same logical payload always yields the same SHA-256, and different content yields a different one. Detects payload conflicts and proves rebuild determinism.
- **Transaction boundary** — the set of database writes that commit or roll back together. Batch acceptance and batch processing each have one; readers never observe a partial batch (ADR-014).
- **Row locking (`SELECT ... FOR UPDATE`)** — serializes state transitions on one aggregate (card, sale, business-day row) across API replicas and workers. `SKIP LOCKED` is used only to claim independent jobs.
- **Immutable fact / append-only ledger** — accepted events, financial postings, gift-card ledger entries, and loyalty operations are never updated or deleted; corrections are new compensating records (ADR-005, ADR-011).
- **CQRS / read model** — writes append facts; reports read disposable projections (`store_day_totals`) that are derived from those facts and can be rebuilt (ADR-017).
- **Projection generation / shadow rebuild** — a rebuild writes into a new generation, is validated by hash, then the active generation pointer is switched atomically so queries see either the old complete result or the new complete one.
- **Escrow / lease** — offline terminals receive a bounded, signed spending authority. Central state keeps the sum of authorized, unclosed leases `R` inside `max(balance,0) + L`, so aggregate offline spend is provably bounded even when stores cannot talk to each other (ADR-015).
- **PN-counter (CRDT)** — per-replica monotonic earned/burned components merged by component-wise maximum. Merge is commutative, associative, and idempotent, so balances converge regardless of upload order; negative results are explicit loyalty debt (ADR-016).
- **Business day** — the store-local half-open interval `[02:00 D, 02:00 D+1)`; exactly 02:00 starts the new day. Occurrence day and posting day are distinct (ADR-009, ADR-010).

---

## Document change history

| Date | Change |
|---|---|
| 2026-12-04 | Created. Recorded T001 ignore policy, verification results, the public-repository blocker, and the planned (not implemented) architecture for reference. |
| 2026-12-04 | T001 privacy blocker resolved by the owner (repository private, `404` on unauthenticated API) and T001 accepted. Added the T002 record (Node 24 / npm pin, manifest, lockfile), its verification table, updated status, debt and execution instructions. |
