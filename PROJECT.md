# PROJECT.md — Aptos P2: Offline-First POS Ledger with Gift-Card Protection

> **Purpose of this file:** This is the product and problem blueprint for every human and AI coding agent working in this repository. Read it before changing code. It is the authoritative description of what we are building and why.
>
> **Confidential assessment material:** Keep the repository private. Do not publish or share the Aptos problem statement, this implementation, screenshots, test data, or solution with other candidates. Aptos permits AI coding tools, but the candidate must be able to explain every line and the design document must reflect the candidate's own reasoning.

## 1. Product summary

Build a central, auditable ledger for a grocery chain with **300 stores and 2,400 POS terminals**. A terminal can lose connectivity for up to **six hours** and must continue accepting supported transactions locally. When connectivity returns, it uploads buffered events in batches. The central system must correctly reconcile duplicates, out-of-order events, and events arriving up to **48 hours late**.

The central ledger handles six event types:

1. `sale`
2. `return`
3. `void`
4. `giftcard_redeem`
5. `loyalty_earn`
6. `loyalty_burn`

The system must produce correct store-day financial totals, retain unresolved returns/voids until their source sale arrives, keep closed business days immutable, bound offline gift-card overspending, make loyalty balances converge across disconnected terminals, and rebuild all read models deterministically from immutable records.

The system is designed as a **modular monolith** with two stateless API replicas, PostgreSQL as the central durable store, and a small POS-terminal simulator backed by SQLite. The design uses Event Sourcing concepts for immutable input history, CQRS-style read models, transactional/idempotent processing, dependency resolution, immutable financial postings, escrowed offline gift-card rights, and a PN-counter for loyalty.

The goal is not to build a complete retail ERP or general ledger. The goal is to meet every P2 assessment requirement with a small, understandable, production-minded architecture whose correctness can be demonstrated under retries, concurrency, out-of-order delivery, outages, and rebuilds.

## 2. Source of truth and assessment scope

The authoritative source material is:

- **Aptos Intern Hiring — Coding Questions.pdf**, P2, pages 5–6 (PDF pages 5 and 6): problem context, requirements, hard core, levels, worked examples, and Definition of Done.
- **Aptos - Coding Guidelines.pdf**, pages 1–2: assessment process, allowed tools, privacy, deliverables, evaluation, and candidate responsibilities.

If this file, another project file, or an agent suggestion conflicts with an explicit Aptos P2 requirement, preserve the Aptos requirement and document the discrepancy. Do not silently weaken a requirement to make implementation easier.

### 2.1 Mandatory business context

- The business has 300 stores and 2,400 terminals.
- A terminal can be offline for as long as six hours.
- Offline transactions are buffered and uploaded later.
- The central service must handle duplicate events, out-of-order events, and events up to 48 hours late.
- Finance's daily totals have been incorrect; correctness and auditability matter.
- Fraud teams have seen one gift card spent at two offline stores at the same time.
- The system owns the central ledger and the rules terminals use while offline.

### 2.2 Every explicit functional requirement

**R1 — Batch ingestion.** Accept batches containing `sale`, `return`, `void`, `giftcard_redeem`, `loyalty_earn`, and `loyalty_burn` events.

**R2 — Duplicate, order, and lateness tolerance.** Events can be duplicated, arrive out of order, and arrive up to 48 hours after occurrence.

**R3 — Orphan returns.** A return can arrive before the sale it references. Persist it as pending and resolve it when the sale arrives. The same dependency-safe design should cover a void arriving before its sale because Aptos's worked example explicitly tests that case.

**R4 — Business-day close.** Each store's business day closes at 02:00 local store time and is reported. A late event must not change a closed day's stored report. Post its effect as an adjustment in the next open business day and link the adjustment to the original business day.

**R5 — Offline gift-card protection.** Offline redemption must have a configurable, provable hard bound on worst-case overspend. Online redemption remains exact. Evaluate store-level balance leases/escrow, per-card offline limits, or a combination, and explain customer-friction trade-offs.

**R6 — Loyalty convergence.** Loyalty earn/burn operations can occur offline at several stores. Merged balances must converge regardless of arrival order. Define and implement a negative-balance policy.

**R7 — Exact money and rebuildability.** All monetary amounts are integer minor units. Every read model can be rebuilt from immutable event/ledger records.

### 2.3 Explicit hard-core expectations

- Exactly-once **effects** on top of at-least-once delivery for every event type. Do not claim exactly-once network delivery.
- A provable offline gift-card overspend bound.
- Convergent loyalty balances, using a CRDT such as a PN-counter or an ordered log per account, with a negative-balance policy.
- Identical read-model output every time it is rebuilt.

### 2.4 Completion levels

**Level 1 — Pass bar**

- Idempotent ingestion on two application replicas.
- Correct net daily totals per store.
- Orphan returns are parked and resolved.

**Level 2 — Strong**

- 02:00 day close with adjustment entries.
- Gift-card scheme with a provable overspend limit.
- Rebuilt read model produces an identical hash.

**Level 3 — Exceptional**

- Convergent loyalty balances with an explicit negative-balance policy.
- Snapshots make a rebuild fast at 10 million events.

Aptos's shared rubric says any working Level 3 item adds up to five points; the project should implement the PN-counter Level 3 item first and snapshots as the additional Level 3/performance objective. Do not sacrifice Level 1 or 2 to chase snapshots.

## 3. Worked examples that must pass

The following are mandatory acceptance scenarios, not optional examples.

| Scenario | Given / when | Required result |
|---|---|---|
| Duplicate event | Sale event `e-101` for $12.50 arrives three times from one terminal | Count once. Store-day total increases by 1,250 minor units, not 3,750. |
| Out-of-order void | Void `v-7` cancelling sale `s-40` arrives before `s-40` | Park the void; after the sale arrives, the sale is voided and contributes zero to the relevant net total. |
| Orphan return | Return `r-9` for sale `s-55` arrives at 10:00; sale arrives at 11:30 | Park at 10:00; resolve when the sale arrives; final net store-day amount is correct. |
| Day close | Store 12's Monday closes at 02:00 Tuesday. A Monday 21:00 sale of $4.50 arrives Tuesday 09:00 | Monday's stored total does not change. Create a +450 minor-unit adjustment on Tuesday linked to Monday. |
| Gift card offline | Card balance $30; example offline allowance $25; stores X and Y each spend $25 while offline | Spend is $50; overdraft is $20, within the example's configured $25 exposure limit; flag and report it at reconciliation. |
| Gift card online | Card balance $30; two simultaneous redemptions of $20 | Exactly one succeeds; balance becomes $10; decline the other. |
| Loyalty merge | Initial points 500; Store X burns 300 and Store Y burns 300 offline | Merged balance is -100 regardless of upload order; apply and log the negative-balance policy. |
| Read-model rebuild | Drop the totals projection and rebuild it from immutable records | SHA-256 of canonical totals is identical before and after. |

## 4. Harness Definition of Done

The project is not complete merely because the APIs return success. The harness must demonstrate all five conditions:

1. Replay **100,000 events**, with **12% duplicates**, shuffled within **48 hours**, **3% orphan returns**, and **20 simulated store outages**. Every store-day total must match an independently computed harness checksum exactly.
2. Run ingestion while store-day totals are queried at **50 requests/second**. No query may observe a partially applied batch.
3. Events received after day close appear only as adjustments. A closed day's stored total never changes.
4. Run the gift-card scenario for **40 cards**, with simultaneous redemptions at **2–5 offline stores**. Per-card overspend must remain at or below the configured hard limit, and every overspend must be flagged.
5. Drop and rebuild the read models. The SHA-256 over the canonical totals table must match exactly.

The harness must be deterministic and reproducible. Use a fixed seed by default and print the seed, scenario parameters, expected hash, actual hash, and failing event IDs when an invariant fails.

## 5. Users and user personas

### 5.1 POS terminal / cashier

Needs to complete supported checkout, return, void, gift-card, and loyalty operations during network outages. The terminal must persist accepted local operations before acknowledging them to the cashier, and must upload them safely after reconnecting. It should not expose customers to duplicate charges caused by retries.

### 5.2 Store manager

Needs trustworthy store-day totals, a clear view of late adjustments, and visibility into offline uploads and unresolved dependencies. Once a business day is closed, the manager must see an immutable report.

### 5.3 Finance / auditor

Needs a trace from each reported amount to its source event and posting, clear occurrence-vs-posting dates, immutable history, reproducible projections, and a matching hash after rebuild.

### 5.4 Fraud / gift-card operations

Needs a provable bound on the total offline spending authority issued for each card, visibility into outstanding leases, alerts for overspend, and safe reconciliation when terminals reconnect.

### 5.5 Loyalty operations

Needs balances that converge from offline earn/burn operations and an explicit policy for negative balances.

### 5.6 Aptos evaluator / engineer

Needs a reproducible `docker compose up` environment, readable modules, meaningful tests of the hard parts, a short design document, clear trade-offs, a README with limits, and the ability to trace a scenario through the code.

## 6. Product boundaries and non-goals

### In scope

- POS event simulator with durable SQLite outbox.
- Central batch ingestion API.
- Two stateless API replicas sharing one PostgreSQL database.
- Background event/batch processing.
- Event identity and duplicate/conflict handling.
- Sale/return/void dependency resolution.
- Store-specific 02:00 business-day logic.
- Immutable financial posting facts and rebuildable daily totals.
- Online gift-card redemption with exact balance enforcement.
- Offline gift-card leases/escrow with a configurable global overspend bound.
- Loyalty PN-counter and negative-balance policy.
- Rebuild jobs, deterministic hashing, and snapshots.
- The Aptos harness and acceptance tests.
- A small audit/reconciliation UI or CLI report only after the correctness core is complete.

### Deliberately out of scope for this assessment

- A complete enterprise general ledger, chart of accounts, tax engine, settlement engine, or payment processor.
- Real card-network integrations or storage of raw payment-card credentials.
- Multi-region active-active PostgreSQL.
- Kubernetes, service mesh, service discovery, or dozens of microservices.
- Kafka/RabbitMQ unless a measured requirement makes the database-backed worker insufficient.
- Real hardware-secure clocks/TPMs for terminals; the lease protocol must state the trust assumption and simulate fencing/closure.
- A full production retail UI. The POS simulator and audit explorer are sufficient.
- Unbounded historical correction policies beyond the assessment's 48-hour event-lateness window. Older events are retained and quarantined for manual exception processing, not silently discarded.

## 7. Core business rules

### 7.1 Money and currency

- Store every amount as a signed or unsigned integer number of the currency's minor units, in PostgreSQL `BIGINT`.
- Never use JavaScript `number` floating-point arithmetic for money. Use `bigint` in the domain layer and decimal-string amounts in JSON where needed to preserve exactness.
- Every monetary amount has an explicit ISO currency code. Do not sum different currencies.
- Currency exponent/minor-unit rules must come from a currency metadata map; do not assume all currencies have two decimal places.
- POS event amounts are non-negative magnitudes; the posting type determines whether the financial effect is positive or negative.

### 7.2 Event identity and idempotency

- Each terminal generates a stable UUID event ID before local persistence.
- A retry reuses the same event ID and the same canonical payload.
- The central database enforces uniqueness; application-memory sets are never the correctness mechanism.
- Identical event ID + identical canonical payload hash is a duplicate retry and has no second effect.
- Identical event ID + different payload hash is an integrity conflict; quarantine/return conflict and alert. Never silently treat it as a duplicate.
- Each domain effect has a unique source-event/effect key so a replay cannot post it twice.

### 7.3 Time semantics

Retain at least:

- `occurred_at`: terminal-reported event occurrence time, stored with an explicit offset/UTC instant.
- `received_at`: server-assigned durable receipt time.
- `processed_at`: server-assigned effect-commit time.
- `original_business_day`: store-local 02:00-cutoff business day derived from occurrence time.
- `posting_business_day`: open business day receiving the accepted financial effect.

Never use server receipt time as a replacement for occurrence time. Use the store's IANA timezone, not a hardcoded UTC offset.

### 7.4 Business-day rule

A business day is the half-open local interval `[02:00 on date D, 02:00 on date D+1)`. Exactly 02:00 belongs to the new business day. If the original business day is open when the effect is committed, post to that day. If it is closed, post to the next open business day as an adjustment referencing the original day. A day-close worker must coordinate with posting workers on the same business-day row. Events already durably received before the close cutoff must be drained/processed or explicitly parked before close is committed; unresolved dependencies are reported and later resolved through the next open day's adjustment rules.

### 7.5 Sale, return, and void

- A sale has a stable `sale_id` and line-level identities/quantities in its payload.
- A return references the original sale and, where applicable, original sale line(s).
- A void references the original sale.
- A return/void whose source sale has not arrived is persisted as `PENDING_DEPENDENCY`.
- When the sale arrives, the dependency resolver locks the sale aggregate and deterministically resolves pending children.
- A sale already posted and later returned/voided gets a compensating posting; the original event/posting is never edited or deleted.
- A sale received together with an earlier pending void must ultimately contribute zero net sales. Preserve the source events and their relationship even if the net financial projection is zero.
- Cumulative returned quantity/amount may not exceed the original sale's refundable quantity/amount. The assessment does not specify all partial-return policies; implement one explicit conservative rule and document it.
- A sale may not be voided twice. Use a unique void effect/constraint.
- A void after a partial return must follow a documented policy (recommended: reject/quarantine unless the residual reversal is precisely computed).

### 7.6 Batch semantics and atomic visibility

- Batch envelope validation happens before persistence. A malformed batch is rejected as a whole.
- Persist batch metadata, new event records, event identities, and batch membership in one transaction.
- Identical events already present are recorded as duplicate outcomes; no duplicate effect is created.
- An ID/payload conflict rejects or quarantines the conflicting batch according to the documented API error contract; it must not overwrite the earlier event.
- A worker applies a bounded batch's available domain effects, processing states, and read-model deltas in one database transaction. Readers see the previous committed state or the complete new state, never a partially applied batch.
- A batch can finish with dependency-pending events. “Batch processing complete” means the batch has been ingested/handled; it does not falsely mean every deferred business dependency has been resolved.
- When a later batch resolves an older pending event, update that event's processing state and create its effects atomically with the resolving transaction.

### 7.7 Gift-card policy

Use a hybrid lease/escrow model:

- `max_offline_overdraft_minor` is a per-card, centrally configured maximum additional risk.
- Each lease also has a per-terminal/store cap. The worked example uses a $25 lease allowance at each of two stores.
- Let `B` be the current centrally reconciled balance and `R` be the sum of all active, unclosed lease authorizations. Enforce `R <= max(B, 0) + L`, where `L` is the configured maximum offline overdraft budget. This guarantees aggregate offline authority cannot authorize more than the reconciled positive balance plus the configured risk allowance.
- Online available balance is conservatively `max(0, B - R)`. Online debits must never consume amounts already reserved for offline leases.
- Issuing/reducing/closing a lease locks the gift-card row and updates lease state transactionally.
- An offline terminal may spend only within its signed lease cap. Each local redemption is persisted locally with a unique event ID.
- A lease remains fully encumbered until the terminal submits its final redemption batch and an authenticated close/fencing acknowledgement. Do not reclaim an uncertain/merely expired lease while a disconnected terminal could still spend it.
- Reconciliation validates the lease identity, terminal, currency, event IDs, and `sum(redemptions) <= authorized_minor`; it applies accepted debits once and releases unused authorization only after safe closure.
- A received offline `giftcard_redeem` event can remain pending lease reconciliation until the terminal closes the lease. An online redemption is applied immediately with a conditional atomic debit.
- Flag and report any balance below zero. Restrict further redemption according to the documented card status policy.
- Example: B=$30, L=$25, two terminal lease caps=$25 each. R=$50 <= $55; if both spend $25, actual spend=$50 and overdraft=$20, which is within L.
- With 2–5 stores, the allocator distributes lease amounts whose combined total still satisfies the global inequality; never grant every store an independent allowance that breaks the global bound.

### 7.8 Loyalty PN-counter policy

- Use one stable replica ID per POS terminal (or a store gateway only if terminals genuinely coordinate through it while offline). The recommended assessment implementation uses terminal IDs as single-writer replicas.
- Each replica maintains monotonic positive/earned (`P`) and negative/burned (`N`) components per customer.
- A local operation is persisted in the terminal's SQLite database before acknowledgement.
- Every loyalty event includes operation/event identity, customer, replica ID, operation type, points, and the replica's cumulative component value after the operation.
- Central merge uses component-wise maximum, never blind addition of whole snapshots. Unique operation IDs protect the audit log from duplicate uploads.
- Balance = sum of merged earned components − sum of merged burned components.
- Initial centrally issued points are represented in a designated central component and distributed to terminal snapshots.
- Negative balance policy: negative points represent loyalty debt. Future earned points offset debt first; only the positive remainder becomes spendable. For the assessment's 500−300−300 example, balance is −100 regardless of merge order.
- A PN-counter guarantees convergence, not no-overspend authorization. Negative balances are explicitly permitted by this policy and must be visible/auditable.

### 7.9 Rebuild and hash

- Read models are disposable projections, not sources of truth.
- Rebuild from immutable financial posting records and immutable gift-card/loyalty operation records derived from the accepted POS event log.
- Posting decisions that depend on business-day closure are persisted as immutable posting facts/close records so a rebuild does not guess based on the current clock.
- Use deterministic projection code/version, stable ordering, integer arithmetic, canonical serialization, and explicit null/zero handling.
- Hash only the defined canonical business columns; exclude volatile metadata such as `updated_at`, build duration, and generated IDs that are not part of the business output.
- Build into a new projection generation, validate hash, then atomically switch the active generation. Never destroy the active read model before a replacement is valid.
- Snapshots include projection name, partition key, last committed partition sequence/watermark, schema version, projection version, payload, and checksum. Replay only records strictly after the snapshot watermark.

## 8. Non-functional requirements and quality attributes

- **Correctness first:** no duplicate financial/loyalty effect, no unbounded gift-card overdraft, no closed-day mutation, deterministic rebuild.
- **Concurrency:** two API replicas and multiple workers share PostgreSQL as the coordination authority.
- **Availability:** terminal-local durable outbox supports up to six hours offline; central ingestion acknowledges only after durable commit.
- **Auditability:** preserve original event, processing state, posting decision, adjustment link, and source IDs.
- **Maintainability:** domain logic must be independent from HTTP, SQL, and UI layers.
- **Performance:** support the provided 100,000-event harness and 50 reads/second while ingesting. Measure before adding infrastructure.
- **Security:** authenticate terminals, authorize store/terminal association, use TLS in a real deployment, keep secrets outside source control, redact sensitive data from logs.
- **Recoverability:** restart-safe worker claims, transactional effects, deterministic rebuild and snapshots.
- **Explainability:** every important state transition and financial effect must be traceable to its source event and reason.

## 9. User experience / demo surface

The UI is secondary to the backend. Build only after all required invariants pass. The recommended differentiator is a **Ledger Time-Travel & Reconciliation Explorer** with:

- Batch timeline: received, processing, applied, pending dependencies, duplicate count.
- Event inspector: event ID, terminal, occurrence time, receipt time, status, reason, and linked references.
- Orphan resolver view: pending return/void and the sale that resolved it.
- Business-day inspector: cutoff, close status, original-day totals, later adjustments, and links.
- Gift-card risk view: current balance, active lease caps, total encumbered rights, configured risk budget, reconciliation and overdraft alerts.
- Loyalty view: per-replica P/N components, merged balance, debt offset history.
- Rebuild view: source watermark, snapshot used, expected hash, rebuilt hash, match/mismatch and duration.

A CLI/HTML report is acceptable if a full React interface would threaten backend correctness or the 24-hour time budget.

## 10. Submission requirements and candidate guidelines

The candidate-guidelines PDF says:

- The take-home assignment has a 24-hour allocation.
- Any programming language/framework and open-source libraries/datastores that run in Docker are permitted.
- AI coding tools are allowed, but the candidate must be able to explain every line; the design document must be the candidate's own reasoning.
- Work must be kept private. Do not copy from or share a solution with other candidates, and do not share the problem statement outside the assessment process.
- ZIP must contain the required project folder and four deliverables: a 1–2 page design document (assumptions, component diagram, data model, consistency, failure handling, deliberate omissions), code with automated hard-core tests, `docker compose up` deployment, and a README explaining run steps and known limits.
- The candidate should unzip and run the submission before sending it.

**Date warning:** The uploaded candidate guidelines list the deadline as **November 28, 2026 at 11:00 PM IST** and results on or before **December 10, 2026**. The current working date for this project context is December 4, 2026, so the printed submission deadline has passed. Confirm with Aptos HR whether an extension/revised deadline applies before relying on this project for submission.

The original coding-assessment PDF also states these common rules:

- Create the project in the candidate's own GitHub account and commit at least once every **two hours**; commit history is part of the evidence.
- Keep the data generator, mocked external services, load script, and invariant checker in a `harness/` directory separate from application code.
- Use open-source Docker images for PostgreSQL and other infrastructure dependencies.
- The application may run locally or on a cloud environment, but the required evaluator-facing startup command is `docker compose up`.
- Save the final archive as `FullName_P2.zip` (replace `FullName` with the candidate's actual full name) and email it to `hr.india@aptos.com`, subject to a confirmed valid deadline/extension.
- The design document must reflect the candidate's own reasoning.

The coding agent may draft documentation and code, but the candidate must inspect, understand, run, and be able to defend the final work. The candidate must personally revise `DESIGN.md` so it represents their reasoning, not simply submit unreviewed generated text.

## 11. Definition of project success

The project is successful only when:

1. Every explicit P2 behavior above is implemented or clearly documented as an assumption where the PDF is underspecified.
2. All Aptos worked examples pass.
3. All five Definition-of-Done checks pass in the reproducible harness.
4. Both API replicas use the same shared database and duplicate/concurrency tests pass against them.
5. `docker compose up --build` starts the complete demo environment.
6. The README accurately explains how to run, test, inspect, and stop the system.
7. The 1–2 page design document describes the actual built architecture, not an aspirational one.
8. No agent marks a task complete without running its stated acceptance checks.
