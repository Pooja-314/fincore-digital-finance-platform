# FinCore — Project Handoff

> **Document role:** Primary onboarding and continuity reference for future OpenCode
> sessions and independent ChatGPT technical reviews.
>
> **Document version:** 1.0
> **Prepared:** 2026-12-10
> **Repository:** `C:\Users\LENOVO\OneDrive\Desktop\Tanaya solutions\FinCore`
> **Branch:** `main`
> **HEAD:** `a965758dbbfee973972cb46b2da897c1fb7ba53e`
> **Approved scope:** Milestones M0–M3 and Milestone 4 Stages A and B (approved by the
> project owner).
>
> **Evidence basis:** This document was written by inspecting the current working tree,
> Git history, all ten migration SQL files, the Prisma schema, route/service source,
> package manifests, tests, and architecture/security/assessment documentation. It does
> **not** re-execute the test suite. Test and validation figures are marked as
> previously reported results. See §10 for items that could not be independently
> verified from repository artifacts.

---

## 1. Project Overview

### 1.1 Project name and purpose

**FinCore** is a simulated Digital Wallet, Ledger and Payment Processing Platform built
as a polyglot monorepo. Its purpose is to satisfy the **15 mandatory assessments** and
their integrated **AI & Agentic Engineering extensions** defined in the *FinCore Project
02 Assessment Handbook*, using production-shaped engineering practices without touching
real money, real customer data, or live banking credentials.

The platform demonstrates:

- a mathematically enforceable double-entry ledger in PostgreSQL;
- authentication, RBAC and object-level authorization;
- an atomic, idempotent transfer engine;
- deterministic Python financial calculations and rule-based risk analytics;
- sandbox payment initiation with HMAC-verified webhooks and durable idempotency;
- a durable PostgreSQL notification outbox and delivery worker.

> **Safety notice:** All data is synthetic and all external integrations are sandbox or
> explicitly labelled mock implementations. FinCore is **not production-ready**.

### 1.2 Technology stack (verified from manifests and installed tooling)

| Layer | Technology | Current status |
| --- | --- | --- |
| Monorepo | npm workspaces (`apps/frontend`, `apps/backend`) + `uv` for Python | Implemented |
| Runtime | Node.js `v22.13.0`, npm `10.9.2` | Verified on workstation |
| Language | TypeScript with strict compiler options | Implemented |
| Backend API | Node.js, Express `4.x`, Zod validation, Helmet, CORS | Implemented |
| ORM / DB access | Prisma ORM / Prisma Client (installed `6.19.3`; manifests declare `^6.5.0`) | Implemented |
| System of record | PostgreSQL 16 (Docker image `postgres:16-alpine`; local server reported as 16.16) | Implemented |
| Cache / queue baseline | Redis 7 (`redis:7-alpine`) | Provisioned in Compose, **not used by backend code** |
| Python service | Python `3.13.1`, FastAPI `0.166.0`, Pydantic `2.14.4`, pytest `8.4.2`, HTTPX `0.29.0`, `uv` `0.11.13` | Implemented (risk/calculations only) |
| Frontend | Next.js App Router / React / Tailwind / TanStack Query declared | **Placeholder only**; no Next.js dependency or UI yet |
| Testing | Vitest + Supertest (backend), pytest + HTTPX (Python) | Implemented for M1–M4 |
| Tooling | ESLint 9 strict type-checked, Prettier 3, `tsc --noEmit` | Implemented |

### 1.3 Architecture

```text
Browser / operator
      │ HTTPS + JWT
      ▼
@fincore/frontend (Next.js — reserved, not implemented)
      │ REST /api/v1
      ▼
@fincore/backend (Express + Prisma) ──────────► PostgreSQL 16 (system of record)
      │                                              ▲
      │ internal HTTP (not yet wired)                │ read-only / derived
      ▼                                              │
fincore-analytics-service (FastAPI) ─────────────────┘
      │
      ▼
Configurable LLM provider (mock / local / hosted — not implemented yet)
```

Core architectural invariants (from `docs/architecture/system-architecture.md`):

1. The frontend never accesses PostgreSQL, Redis or secrets directly.
2. `@fincore/backend` is the **sole authoritative writer** to financial tables.
3. The analytics service is compute/read-only and never mutates ledger balances.
4. PostgreSQL is the single system of record; Redis is ephemeral and non-authoritative.
5. Multi-step financial operations execute in one PostgreSQL ACID transaction.
6. Background work is retry-safe and idempotent.
7. Corrections use reversal journals; posted entries are never edited.
8. All services expose `/health` and `/ready` and emit structured JSON logs with
   correlation IDs.

### 1.4 Repository structure (actual)

```text
FinCore/
├── .github/workflows/ci.yml          # Baseline CI (quality checks only)
├── apps/
│   ├── backend/
│   │   ├── prisma/
│   │   │   ├── schema.prisma         # 17 models, 20 enums
│   │   │   └── migrations/           # 10 applied migrations
│   │   ├── src/
│   │   │   ├── app.ts                # Express composition
│   │   │   ├── index.ts              # startServer(): HTTP + worker lifecycle
│   │   │   ├── main.ts               # Executable entry point (M4 Stage B)
│   │   │   ├── config/env.ts         # Zod-validated configuration
│   │   │   ├── db/{client,ledger}.ts
│   │   │   ├── lib/, middleware/
│   │   │   ├── notifications/        # adapter, service, worker
│   │   │   ├── payments/             # sandbox provider interface
│   │   │   ├── routes/               # auth, customers, accounts, transactions,
│   │   │   │                         # transfers, payments, webhooks, reconciliation
│   │   │   └── services/             # auth, transfer, payment, reconciliation
│   │   ├── tests/                    # 6 Vitest suites, 92 tests total
│   │   ├── tsconfig.json             # typecheck config (src + tests)
│   │   └── tsconfig.build.json       # emit config (src → dist)
│   ├── frontend/                     # Service-boundary placeholder only
│   └── analytics-service/            # FastAPI calculations + risk analytics
├── docs/
│   ├── architecture/                 # system, DB, transfers/analytics, payments, ADRs
│   ├── assessments/                  # 15-assessment traceability matrix
│   ├── contracts/openapi.yaml        # OpenAPI 3.1, version 0.3.0
│   ├── environment/                  # dependency verification
│   ├── project-status/handoff.md     # this document
│   └── security/                     # security architecture, auth/RBAC design
├── .env.example                      # Placeholder-only template
├── docker-compose.yml                # PostgreSQL 16 + Redis 7 with health checks
├── eslint.config.mjs
├── package-lock.json
├── package.json
├── tsconfig.base.json
└── README.md
```

### 1.5 Financial integrity principles

Derived from `docs/architecture/database-principles.md` and enforced in migrations:

- Every posted journal is balanced **per currency**: `Σ debits = Σ credits`.
- Monetary values are stored as integer minor units (`BIGINT`), never floating point.
- Posted ledger entries are append-only; `UPDATE`/`DELETE` is rejected by triggers.
- Journals follow `DRAFT → POSTED`; at least two entries are required at commit.
- Corrections use linked `REVERSAL` journals, never destructive edits.
- Account currency cannot change once any ledger entry, hold or settlement exists.
- Holds reserve funds without posting ledger entries; available balance =
  ledger balance − active holds.
- Idempotency is enforced durably with `(scope, key)` uniqueness and request hashes.
- Audit events are append-only and immutable.

### 1.6 Security principles

From `docs/security/security-architecture.md` and implemented controls:

- Synthetic data only; no real PII, PAN/CVV, or banking credentials.
- Passwords hashed with Node `scrypt` (random per-user salt, constant-time compare).
- Short-lived HS256 access JWTs; opaque refresh tokens stored only as SHA-256 hashes.
- Refresh rotation with reuse detection that revokes the whole token family.
- Deny-by-default RBAC (`CUSTOMER`, `SUPPORT`, `RISK_ANALYST`, `ADMIN`) plus
  object-level ownership checks to prevent IDOR/BOLA.
- Mandatory `Idempotency-Key` on financial mutation endpoints.
- Webhook HMAC-SHA256 over timestamp + raw body, replay window, payload-hash binding.
- Strict Zod validation, Helmet headers, CORS allowlist, correlation IDs, structured
  logs, and central redaction of secrets/tokens.
- Secrets supplied only through environment variables; `.env` files are Git-ignored.

### 1.7 The 15 handbook assessments and milestone mapping

The **approved project plan** uses the milestone numbering below. Note that the
repository's `docs/assessments/traceability-matrix.md` still uses an earlier, more
granular numbering (its "Milestone 1" includes auth, its "Milestone 2" is Python, etc.)
and several detailed status rows are stale. The authoritative plan is this table.

| # | Assessment | Primary milestone | Status at handoff |
| --- | --- | --- | --- |
| 01 | Financial customer frontend | M5 | Not started (placeholder) |
| 02 | Financial REST APIs | M2 | Core implemented; LLM-backed endpoints deferred |
| 03 | Double-entry ledger database | M1 | Implemented; pgvector similarity deferred |
| 04 | Financial identity and authorization | M2 | Core implemented; MFA/lockout/rate limiting deferred |
| 05 | Python financial calculations | M3 | Core Decimal library implemented; AI pipelines deferred |
| 06 | FastAPI risk analytics | M3 | Rule-based risk + ops reporting implemented; AI retrieval deferred |
| 07 | Transfer consistency engine | M3 | Atomic transfer + reversal implemented; agentic workflows deferred |
| 08 | Payment and notification integrations | M4 | Stage A + B implemented; Stage C/D pending |
| 09 | Containerized financial stack | M6 | Compose baseline (DB/Redis) only |
| 10 | Git and change governance | M6 | Conventional commits baseline only |
| 11 | Secure financial CI/CD | M6 | Quality-check CI baseline only |
| 12 | Ledger and payment testing | M6 | Incremental suites exist; full strategy pending |
| 13 | Financial API contracts | M6 | OpenAPI 3.1 published for current routes |
| 14 | Secure deployment and recovery | M7 | Not started |
| 15 | Financial incident simulation | M7 | Not started |

---

## 2. Approved Milestone History

**Approval basis:** The project owner has stated that M0–M3 and M4 Stages A and B are
officially approved after independent review. The implementation details below come
from the current tree. Test/validation figures are previously reported results unless
explicitly described as source inspection.

### 2.1 Milestone 0 — Repository foundation and tooling

**Status:** Approved.

**Components implemented**

- npm-workspaces monorepo with `@fincore/frontend` and `@fincore/backend`, plus a
  separately managed Python service via `uv`.
- Strict shared TypeScript configuration (`strict`, `noUncheckedIndexedAccess`,
  `exactOptionalPropertyTypes`, `noImplicitOverride`, `noImplicitReturns`,
  `noFallthroughCasesInSwitch`, `verbatimModuleSyntax`).
- Root ESLint 9 flat config using strict/stylistic type-checked rules, Prettier config,
  `.editorconfig`, `.gitignore`, `.prettierignore`.
- `docker-compose.yml` providing PostgreSQL 16 and Redis 7 with health checks, named
  volumes and loopback-only port bindings.
- Baseline GitHub Actions workflow (format, lint, typecheck; Python sync/compile).
- Placeholder-only `.env.example`, repository README, architecture/security/assessment
  documentation set.
- Service-boundary placeholders in `apps/backend/src/index.ts` and
  `apps/frontend/src/index.ts`.

**Key decisions**

- ADR-001: single polyglot monorepo (npm workspaces + `uv`).
- ADR-004: strict TypeScript baseline.
- ADR-006: PostgreSQL 16 + Redis 7 via Compose as the local infrastructure baseline.
- Redis is design-reserved for ephemeral concerns and is never financial truth.

**Migrations:** none.

**Endpoints/services:** none in M0 (boundaries only).

**Tests/validation (previously reported)**

- `npm install`: succeeded with 113 packages and 0 reported vulnerabilities.
- `npm run typecheck`, `npm run lint`, `npm run format:check`: passed.
- `uv sync --dev --directory apps/analytics-service`: 21 Python packages installed;
  `compileall` and imports passed.
- `docker-compose config --quiet`: exit code 0.
- Secret exclusion check: only `.env.example` present.

**Git commit:** `d1897be chore(init): scaffold FinCore repository and Milestone 0 documentation`.

**Known limitations**

- Frontend and backend are placeholders; no business endpoints or tables.
- CI is a baseline quality gate only; it does not run integration tests or build
  container images.

### 2.2 Milestone 1 — PostgreSQL schema, double-entry ledger and financial integrity

**Status:** Approved (including three remediation passes).

**Components implemented**

- 11 core tables: `currencies`, `customers`, `financial_accounts`,
  `ledger_journals`, `ledger_entries`, `account_holds`, `settlement_records`,
  `audit_events`, `idempotency_keys`, `ai_documents`, `ai_document_chunks`.
- 13 enums introduced here (`CustomerStatus` through `AiReindexStatus`).
- Deferred constraint triggers validating balanced journals at commit per currency.
- Append-only ledger entries and audit trail; journal lifecycle and reversal rules.
- Holds and settlement state machines with currency/account checks.
- AI-ready document/chunk metadata with authorization scopes and retention fields.
- `apps/backend/src/db/ledger.ts` posting and balance helpers.

**Key decisions**

- Integer minor units (`BIGINT`) plus explicit ISO-4217 precision in `currencies`.
- Deferred constraint triggers instead of row-level checks for multi-row balance.
- Reversal journals instead of updates/deletes.
- Account currency immutability after any financial activity, enforced with `FOR SHARE`
  locking to serialize against concurrent entry/hold/settlement creation.
- `pgvector` deferred because `postgres:16-alpine` does not bundle the extension;
  portable `DOUBLE PRECISION[]` embeddings + metadata are stored instead.

**Migrations (4)**

1. `20261209144503_init_financial_ledger`
2. `20261209150000_harden_posted_journal_immutability`
3. `20261209151500_harden_ledger_update_currency_and_reversal_integrity`
4. `20261209152500_protect_account_currency_across_holds_and_settlements`

**Endpoints/services:** no public endpoints in M1; ledger functions and triggers only.

**Tests/validation (previously reported)**

- 32 real-PostgreSQL database integration tests passing
  (`tests/database.integration.test.ts`), covering schema constraints, DRAFT→POSTED
  lifecycle, deferred balancing, multi-currency journals, immutability, reversal
  integrity, holds/settlements, currency-race serialization, audit immutability and
  tenant-scoped AI metadata.

**Git commits**

- `4ca8661 feat(database): implement financial schema and double-entry ledger foundation`
- `9e9f6ba fix(database): harden posted-journal immutability and add ledger regression tests`
- `05b0440 fix(database): validate ledger entry updates, lock account currency, and enforce reversal lifecycle`
- `813849b fix(database): protect account currency across holds and settlements with row locking`

**Known limitations**

- No cached mutable balance column by design; overdraft serialization belongs to M3.
- Native vector index/similarity search not implemented.
- Holds/settlements are modelled and enforced but partly unused by later flows.

### 2.3 Milestone 2 — Authentication, authorization and REST APIs

**Status:** Approved (including a security hardening pass).

**Components implemented**

- `auth_users` and `refresh_sessions` tables plus `UserRole` enum.
- `auth.service.ts`: registration, login, refresh rotation, logout, profile.
- JWT access tokens (HS256) and hashed opaque refresh tokens.
- `requireAuth`, `requireRoles` middleware; ownership enforcement for accounts,
  ledger entries and transaction queries.
- Reusable PostgreSQL idempotency middleware (`withIdempotency`) with request hashing,
  replay, conflict detection, stale/FAILED reclamation and persistence failure handling.
- REST routers for auth, customers, admin customers, accounts and transactions.
- `/health` (liveness) and `/ready` (PostgreSQL readiness) endpoints.
- Zod-based configuration validation with fail-fast startup on missing/weak JWT secrets.

**Key decisions**

- Node `scrypt` instead of an external native dependency; 16-byte random salt.
- Refresh tokens stored only as SHA-256 hashes; rotation and reuse detection are
  transactional with `FOR UPDATE`.
- Self-registration always forces `role = CUSTOMER` and rejects role/isActive fields.
- Registration responses are never cached by idempotency.
- RBAC is deny-by-default with explicit ownership checks.

**Migrations (1)**

- `20261209154000_add_auth_and_rbac_foundations`

**Endpoints (under `/api/v1`)**

| Method | Path | Access |
| --- | --- | --- |
| POST | `/auth/register` | Public |
| POST | `/auth/login` | Public |
| POST | `/auth/refresh` | Public (refresh token) |
| POST | `/auth/logout` | Public (refresh token) |
| GET | `/auth/me` | Authenticated |
| GET | `/customers/me` | `CUSTOMER` |
| PATCH | `/customers/me` | `CUSTOMER` (idempotent) |
| GET | `/admin/customers` | `ADMIN` |
| GET | `/accounts` | Authenticated, ownership/privileged |
| GET | `/accounts/:accountId` | Authenticated, ownership/privileged |
| GET | `/accounts/:accountId/ledger-entries` | Authenticated, ownership/privileged |
| GET | `/transactions` | Authenticated, ownership/privileged |
| GET | `/health`, `/ready` | Public (root, not `/api/v1`) |

**Tests/validation (previously reported)**

- 14 API integration tests passing (`tests/api.integration.test.ts`), covering
  configuration fail-fast, health/readiness, registration/login, JWT rejection,
  refresh rotation/reuse revocation, RBAC/IDOR, validation, idempotency replay/conflict,
  concurrent duplicate handling and persistence-failure behavior.

**Git commits**

- `0db1f4b feat(api): implement authentication, RBAC, and core REST APIs`
- `8bc1e50 fix(security): harden registration confidentiality, atomic refresh rotation, and durable idempotency`

**Known limitations**

- MFA, login rate limiting and account lockout are not implemented.
- Redis-backed rate limiting/lock hints are designed but unused.
- AI security guards and LLM-backed API routes are deferred.
- `PATCH /customers/me` is restricted to `CUSTOMER`; admin profile editing is absent.

### 2.4 Milestone 3 — Financial calculations, risk analytics and transfer consistency

**Status:** Approved (including reversal/recovery hardening).

**Components implemented**

- `transfers` table plus `TransferStatus` enum and lifecycle trigger.
- `transfer.service.ts` and transfer routes for creation and admin reversal.
- Deterministic account locking (`ORDER BY id ASC FOR UPDATE`), available-balance
  calculation (ledger − active holds), atomic double-entry posting, audit events and
  transactional idempotency, including reversal idempotency.
- Python `calculations.py`: `Decimal`-only fee, simple/compound interest, statement
  aggregation, reconciliation and benchmark functions; banker's rounding default.
- FastAPI analytics app with `/health`, `/ready`, synthetic risk dataset, rule-based
  risk analysis and operations reporting.
- Documentation: `docs/architecture/transfers-and-analytics.md`.

**Key decisions**

- Transfers execute entirely in one PostgreSQL transaction with deterministic lock
  ordering to avoid deadlocks and double-spend.
- Available balance includes active holds; overdraft is rejected unless the account
  explicitly allows negative balances.
- Reversal requires the recipient to have sufficient available funds unless negative
  balances are permitted; otherwise the whole reversal rolls back.
- Reversal idempotency is keyed by `{transferId, reason}`.
- Python money uses `decimal.Decimal` exclusively with explicit rounding modes.
- Risk scoring is deterministic, explainable heuristics — not a trained ML model.

**Migrations (1)**

- `20261209171000_add_transfers_table`

**Endpoints/services**

| Method | Path | Access |
| --- | --- | --- |
| POST | `/api/v1/transfers` | `CUSTOMER`, `ADMIN`; requires `Idempotency-Key` |
| POST | `/api/v1/transfers/:transferId/reverse` | `ADMIN`; optional/transactional `Idempotency-Key` |

Analytics service:

- `GET /health`, `GET /ready`
- `GET /api/v1/risk/sample-dataset`
- `POST /api/v1/risk/analyze`
- `POST /api/v1/reports/operations`

**Tests/validation (previously reported)**

- 12 transfer integration tests passing (`tests/transfers.integration.test.ts`):
  atomic posting, insufficient funds, validation/auth boundaries, idempotent replay
  and conflict, concurrent duplicate transfers, concurrent overdraft prevention,
  mid-transaction rollback, reversal, reversal balance checks and concurrent reversal.
- Python tests present: 7 calculation tests + 4 risk API tests (11 test functions,
  verified by source inspection). The latest pytest pass report is not stored in the
  repository.

**Git commits**

- `5864fb0 feat(fincore): implement transfer consistency engine, Python calculations, and FastAPI risk analytics`
- `a965758 fix(transfers): enforce recipient available-balance check and transactional idempotency on reversal`

**Known limitations**

- Transfers do not call the FastAPI risk service inline.
- Stateful agentic transfer workflows and AI extensions are deferred.
- Transfer state machine is simplified (`PENDING → COMPLETED | FAILED`,
  `COMPLETED → REVERSED`) versus the handbook's richer illustrative states.
- The analytics service does not enforce `INTERNAL_SERVICE_TOKEN` (see §7).

### 2.5 Milestone 4 Stage A — Payments, webhook security and payment hardening

**Status:** Approved. **Uncommitted** in Git.

**Components implemented**

- `apps/backend/src/payments/provider.interface.ts`: deterministic
  `SandboxMockPaymentProvider` (`MOCK_SANDBOX`) with in-memory provider idempotency,
  HMAC signing/verification helpers and replay-window configuration.
- `payment.service.ts`: three-phase initiation (durable claim → provider call →
  durable completion), payload binding, settlement, account revalidation and
  notification enqueue.
- `payments.routes.ts`: initiation, list and detail with explicit public projections.
- `webhooks.routes.ts`: unauthenticated-but-HMAC-protected provider callback.
- `reconciliation.service.ts` + admin routes: read-only comparison of payments,
  webhooks and posted journals (early Stage C groundwork).
- `payments`, `webhook_events`, `notification_outbox` tables and five enums.
- Raw-body capture (`express.json` verify hook) for exact HMAC verification.
- Required `PAYMENT_WEBHOOK_SECRET` with placeholder/entropy rejection.
- Database triggers/checks for payment lifecycle, webhook snapshot integrity and
  outbox state.

**Key decisions**

- Provider calls cannot join a PostgreSQL transaction, so initiation is split into
  durable claim, external call and durable completion. Retries reuse the persisted
  `referenceId` as the provider idempotency key.
- Ledger posting happens only after a verified `payment.succeeded` webhook, never at
  initiation.
- Webhooks deduplicate by `(provider_name, external_event_id)` and compare payload
  hashes; a mutated replay is rejected and never overwrites the stored snapshot.
- Settlement re-locks and revalidates target and clearing accounts inside the
  settlement transaction.
- Customer responses exclude internal identifiers and ORM bookkeeping fields.
- Reconciliation is strictly read-only.

**Migrations (2)**

1. `20261209174500_add_payments_webhooks_notifications`
2. `20261209190000_harden_payment_webhook_notification_invariants`

**Endpoints/services**

| Method | Path | Access |
| --- | --- | --- |
| POST | `/api/v1/payments` | `CUSTOMER`, `ADMIN`; requires `Idempotency-Key` |
| GET | `/api/v1/payments` | Authenticated; customers scoped to own accounts |
| GET | `/api/v1/payments/:paymentId` | Authenticated + ownership/RBAC |
| POST | `/api/v1/webhooks/:provider` | Provider HMAC (no user bearer token) |
| GET | `/api/v1/admin/reconciliation` | `ADMIN`, `RISK_ANALYST` |
| POST | `/api/v1/admin/reconciliation/run` | `ADMIN`, `RISK_ANALYST` |

The reconciliation surface is a **read-only** current-state comparison: `GET` computes
and returns the current report, and `POST .../run` recomputes the same report and appends
an audit event. Report pagination, persisted report history, scheduled runs, automated
repair and operator resolution workflows are **not** implemented. Dead-letter
inspection/replay endpoints are also **not** implemented. See §7.3 and §8.1.

**Notification events enqueued by the payment flow:** `PAYMENT_INITIATED`,
`PAYMENT_SUCCEEDED`, `PAYMENT_FAILED`. `PAYMENT_REVERSED` exists in the enum but no
current producer enqueues it.

**Tests/validation (previously reported)**

- 17 payment integration tests passing (`tests/payments.integration.test.ts`):
  webhook-secret validation, duplicate initiation, provider-accepted/persistence-failure
  recovery, declined sandbox payments, webhook replay and mutated payload rejection,
  concurrent duplicate webhooks, invalid signature/expired timestamp, balanced
  settlement, account revalidation, public projections, and database invariants.

**Git commit:** none — Stage A/B remain uncommitted.

**Known limitations**

- Payment rail is `MOCK_SANDBOX` only; the provider idempotency cache is in memory and
  lost when the process/provider instance is recreated. Local recovery determinism does
  not prove a real provider would deduplicate.
- No payment cancellation, refund, payout or status-sync public API.
- The M1 `settlement_records` table is not used by the payment flow.
- Out-of-order terminal-state conflicts surface as webhook failures; there is no
  compensating ledger workflow.
- `PaymentStatus.CREATED`/`PROCESSING` and `WebhookProcessingStatus.IGNORED` remain
  reserved states without a complete public workflow.

### 2.6 Milestone 4 Stage B — Notification outbox, worker, retries, leases and dead-letter recovery

**Status:** Approved after two blocker corrections. **Uncommitted** in Git.

**Components implemented**

- `notification.adapter.ts`: provider-independent delivery contract plus explicitly
  labelled `MockNotificationAdapter` (`mode = MOCK`, no network I/O).
- `notification.service.ts`: durable deduplicated enqueue inside the caller's
  transaction plus a one-shot dispatcher.
- `notification.worker.ts`: claim/lease, bounded exponential backoff, attempt limits,
  terminal dead-lettering, final-attempt crash recovery, stale-completion guard,
  graceful start/stop.
- `src/main.ts`: executable entry point that calls `startServer()` exactly once when
  the module is the process entry file.
- `apps/backend/tsconfig.build.json`: emit configuration (`src → dist`, source maps).
- Package scripts: `build`, `start`, `dev`.
- Startup wiring in `index.ts`: worker starts inside the `app.listen` callback and is
  stopped on `SIGINT`/`SIGTERM` before closing HTTP and disconnecting Prisma.
- `tests/startup.integration.test.ts`: proves importing the entry module does not start
  the server, worker or shutdown handlers.
- Additive lease and dead-letter migrations.

**Key decisions**

- PostgreSQL outbox + `FOR UPDATE SKIP LOCKED` leases is the durable queue. Redis is
  deliberately not used; it would not improve durability here.
- Terminal failure is `status = FAILED` + `dead_lettered_at` because the enum has no
  `DEAD_LETTER` value and `max_attempts` is immutable in the Stage A trigger.
- A **final-attempt recovery sweep** runs before every claim. It atomically dead-letters
  expired leases where `attempt_count >= max_attempts`, clears lease fields, preserves
  attempt limits, and prevents a stale in-flight worker from resurrecting the row
  (completion updates require `dead_lettered_at IS NULL`).
- Delivery is **at-least-once**, not exactly-once. Exactly-once would require a real
  provider that durably honours an idempotency key.
- The bundled adapter is non-production and has no external side effects.

**Migrations (2)**

1. `20261210010000_add_notification_worker_lease`
2. `20261210020000_add_notification_dead_letter_marker`

**Endpoints/services:** no new public HTTP endpoints; operator access is via the
database. Internal components are the worker, adapter and service above.

**Tests/validation (previously reported)**

- 16 real-PostgreSQL notification tests passing
  (`tests/notifications.integration.test.ts`): successful delivery, transient retry and
  backoff, permanent dead-letter, attempt exhaustion, concurrent claims, abandoned-lease
  recovery, final-attempt crash recovery for `max_attempts = 1` and `> 1`, no reclaim
  after dead-lettering, stale-worker race, deduplicated enqueue, tenant isolation,
  financial isolation and graceful shutdown.
- 1 startup test passing (`tests/startup.integration.test.ts`).
- Executable startup was previously verified by building and running `dist/main.js`;
  logs showed `notification_worker_started` and `backend_server_started`. The `dist/`
  output was removed afterward.

**Git commit:** none — Stage A/B remain uncommitted.

**Known limitations**

- MOCK adapter only; no real email/SMS provider.
- At-least-once delivery; duplicate delivery is possible after a crash.
- No dead-letter inspection/replay API or UI.
- The worker runs in-process in every backend instance. Database leasing prevents
  double-delivery races, but there is no separate worker deployment, leader election or
  supervisor.

### 2.7 Approval vs validation distinction

- **Independently reviewed and approved:** M0, M1, M2, M3, M4 Stage A and M4 Stage B.
  Approval was communicated by the project owner; reviewer identity, dates and written
  review artifacts are not stored in this repository.
- **Agent-reported validation:** the test counts, Prisma status, typecheck, lint,
  formatting and Docker Compose results cited above were produced during earlier
  implementation sessions. They are **not** re-executed as part of this handoff.
- **Source-inspected facts:** every file path, migration name, model/enum count, route
  path, script and commit hash in this document was read from the current tree.

---

## 3. Current Git and Working-Tree State

### 3.1 HEAD

| Item | Value |
| --- | --- |
| Branch | `main` |
| HEAD | `a965758dbbfee973972cb46b2da897c1fb7ba53e` |
| Commit message | `fix(transfers): enforce recipient available-balance check and transactional idempotency on reversal` |
| Commit date | 2026-12-09 23:01:18 +0530 |

### 3.2 Uncommitted work

- **Staged:** nothing (`git diff --cached` is empty).
- **Modified:** 12 tracked files.
- **Untracked:** 20 files including this handoff document (19 before it was created);
  `git status -uall` lists each file individually.
- **M4 Stage A/B:** remain **uncommitted**.
- **Total changed/untracked paths:** 32 including this document (31 before).

**Modified files**

```text
.env.example
apps/backend/README.md
apps/backend/package.json
apps/backend/prisma/schema.prisma
apps/backend/src/app.ts
apps/backend/src/config/env.ts
apps/backend/src/index.ts
apps/backend/src/types/express.d.ts
apps/backend/tests/api.integration.test.ts
apps/backend/tests/transfers.integration.test.ts
docs/assessments/traceability-matrix.md
docs/contracts/openapi.yaml
```

**Untracked files**

```text
apps/backend/prisma/migrations/20261209174500_add_payments_webhooks_notifications/migration.sql
apps/backend/prisma/migrations/20261209190000_harden_payment_webhook_notification_invariants/migration.sql
apps/backend/prisma/migrations/20261210010000_add_notification_worker_lease/migration.sql
apps/backend/prisma/migrations/20261210020000_add_notification_dead_letter_marker/migration.sql
apps/backend/src/main.ts
apps/backend/src/notifications/notification.adapter.ts
apps/backend/src/notifications/notification.service.ts
apps/backend/src/notifications/notification.worker.ts
apps/backend/src/payments/provider.interface.ts
apps/backend/src/routes/payments.routes.ts
apps/backend/src/routes/reconciliation.routes.ts
apps/backend/src/routes/webhooks.routes.ts
apps/backend/src/services/payment.service.ts
apps/backend/src/services/reconciliation.service.ts
apps/backend/tests/notifications.integration.test.ts
apps/backend/tests/payments.integration.test.ts
apps/backend/tests/startup.integration.test.ts
apps/backend/tsconfig.build.json
docs/architecture/payments-and-notifications.md
docs/project-status/handoff.md
```

### 3.3 Milestone attribution warning

Do **not** assume the entire uncommitted set belongs to one milestone:

- Most changes are M4 Stage A/B (payments, webhooks, notifications, startup, schemas,
  routes, env, OpenAPI, traceability, README).
- `apps/backend/tests/api.integration.test.ts` and
  `apps/backend/tests/transfers.integration.test.ts` contain small M4-driven changes
  (adding the now-required `PAYMENT_WEBHOOK_SECRET` to their test configuration).
- `apps/backend/src/index.ts` previously held the backend service boundary and now also
  contains the notification-worker lifecycle wiring.
- The whole uncommitted set is one review unit and must be preserved together.

### 3.4 Important new Stage B files that must be preserved

- `apps/backend/src/main.ts`
- `apps/backend/tsconfig.build.json`
- `apps/backend/tests/startup.integration.test.ts`
- `apps/backend/src/notifications/notification.worker.ts`
- `apps/backend/src/notifications/notification.adapter.ts`
- `apps/backend/src/notifications/notification.service.ts`
- Both Stage B migrations

### 3.5 Existing review archive

An independent-review archive was previously created outside the repository at:

`C:\Users\LENOVO\OneDrive\Desktop\fincore-stageB-final-review.zip`

- 95 files, 242,525 bytes
- SHA-256 `E7FAFB1267F38457AF37923F3EB7F1E43257E4785CFBD2C64027EF61D452F865`
- Verified against the working tree at packaging time.

It is a snapshot and does not include this handoff document.

---

## 4. Database and Migration Inventory

### 4.1 Migration inventory (all 10, chronological)

| # | Migration | Purpose | Affected tables / constraints |
| --- | --- | --- | --- |
| 1 | `20261209144503_init_financial_ledger` | Initial financial schema and ledger foundation | Creates `currencies`, `customers`, `financial_accounts`, `ledger_journals`, `ledger_entries`, `account_holds`, `settlement_records`, `audit_events`, `idempotency_keys`, `ai_documents`, `ai_document_chunks`; 13 enums; FKs, unique indexes, amount/currency/state checks; triggers `trg_ledger_entries_validate_insert`, `trg_ledger_entries_immutable`, `trg_ledger_journals_lifecycle`, deferred `trg_ledger_journals_balanced` and `trg_ledger_entries_balanced`, `trg_account_holds_rules`, `trg_settlement_records_rules`, `trg_audit_events_immutable` |
| 2 | `20261209150000_harden_posted_journal_immutability` | Close a posted-journal mutation gap | Replaces `fn_validate_ledger_entry_insert()` so entries can only be inserted while the parent journal is `DRAFT`; blocks later INSERT/UPDATE/DELETE (including direct SQL) for POSTED/VOIDED/REVERSED journals |
| 3 | `20261209151500_harden_ledger_update_currency_and_reversal_integrity` | Remediation pass 2: update validation, currency immutability, reversal lifecycle | Replaces `fn_validate_ledger_entry_insert()` and `fn_prevent_posted_ledger_entry_mutation()`; adds `trg_ledger_entries_validate_update` and `trg_financial_accounts_protect_currency`; replaces `fn_enforce_journal_lifecycle()` and recreates `trg_ledger_journals_lifecycle` (POSTED→REVERSED requires a POSTED reversal journal; REVERSAL requires original POSTED) |
| 4 | `20261209152500_protect_account_currency_across_holds_and_settlements` | Remediation pass 3: protect currency across holds/settlements and serialize races | Replaces `fn_protect_account_currency_change()` to block currency changes when any ledger entry, hold or settlement exists; replaces `fn_enforce_account_hold_rules()` and `fn_enforce_settlement_rules()` with `FOR SHARE` account locking |
| 5 | `20261209154000_add_auth_and_rbac_foundations` | Authentication/RBAC persistence | Creates `UserRole` enum, `auth_users`, `refresh_sessions`; unique email/customer/token-hash indexes; FK to `customers` and cascade from `auth_users` |
| 6 | `20261209171000_add_transfers_table` | Transfer consistency engine | Creates `TransferStatus` enum and `transfers` table; positive amount, distinct accounts and reversal-journal checks; unique reference/idempotency/journal/reversal-journal indexes; 7 FKs; `fn_enforce_transfer_lifecycle()` + `trg_transfers_lifecycle` |
| 7 | `20261209174500_add_payments_webhooks_notifications` | Stage A payment, webhook and outbox persistence | Creates `PaymentStatus`, `WebhookProcessingStatus`, `NotificationChannel`, `NotificationStatus`, `NotificationEventType`; tables `payments`, `webhook_events`, `notification_outbox`; unique payment reference/idempotency/journal/(provider, reference), webhook `(provider, external_event_id)` and outbox deduplication indexes; FKs; initial `fn_enforce_payment_lifecycle()` + `trg_payments_lifecycle` |
| 8 | `20261209190000_harden_payment_webhook_notification_invariants` | Stage A hardening of invariants | Adds payment failed/cancelled/succeeded/journal checks; replaces `fn_enforce_payment_lifecycle()` (identity immutability, one-time provider reference, SUCCEEDED requires POSTED journal, account/currency validation); adds webhook payload-hash/amount/attempt/processed-at checks, `fn_enforce_webhook_event_integrity()` + `trg_webhook_events_integrity`; adds outbox attempt/sent-at checks and `fn_enforce_notification_outbox_integrity()` + `trg_notification_outbox_integrity` |
| 9 | `20261210010000_add_notification_worker_lease` | Stage B worker leasing | Adds `notification_outbox.locked_until`, `processing_started_at`; creates `notification_outbox_claim_idx` on `(status, next_retry_at, locked_until)`; adds `notification_outbox_lock_consistency_chk` (both timestamps set or both NULL) |
| 10 | `20261210020000_add_notification_dead_letter_marker` | Stage B explicit terminal marker | Adds `notification_outbox.dead_lettered_at`; partial index `notification_outbox_retryable_idx` on `(status, next_retry_at) WHERE dead_lettered_at IS NULL`; adds `notification_outbox_dead_letter_chk` distinguishing retry-scheduled FAILED (next_retry_at set, no marker) from terminal FAILED (no next_retry_at, marker set) |

All ten migrations were previously reported as applied and up to date. They are
forward-only; **applied migrations must never be edited**.

### 4.2 Current Prisma schema

- **Models (17):** `Currency`, `Customer`, `FinancialAccount`, `LedgerJournal`,
  `LedgerEntry`, `AccountHold`, `SettlementRecord`, `AuditEvent`, `IdempotencyKey`,
  `AiDocument`, `AiDocumentChunk`, `AuthUser`, `RefreshSession`, `Transfer`, `Payment`,
  `WebhookEvent`, `NotificationOutbox`.
- **Enums (20):** `CustomerStatus`, `AccountType`, `AccountStatus`, `EntryDirection`,
  `JournalType`, `JournalStatus`, `HoldStatus`, `SettlementStatus`, `ActorType`,
  `IdempotencyStatus`, `AiSourceType`, `AiAccessScope`, `AiReindexStatus`, `UserRole`,
  `TransferStatus`, `PaymentStatus`, `WebhookProcessingStatus`, `NotificationChannel`,
  `NotificationStatus`, `NotificationEventType`.
- Schema file: `apps/backend/prisma/schema.prisma`.
- Primary keys are UUIDs; money is `BigInt` minor units; timestamps are
  `TIMESTAMPTZ(6)`; currency codes are `CHAR(3)`.

### 4.3 Ledger integrity rules

- Posted journals must have ≥ 2 entries and balance per currency; enforced by deferred
  constraint triggers at COMMIT.
- Entries may only be inserted while the journal is `DRAFT`.
- Entries of POSTED/REVERSED journals cannot be updated or deleted.
- Journals cannot be deleted once POSTED/REVERSED; core financial fields are immutable.
- Reversal requires a POSTED original; POSTED→REVERSED requires an existing POSTED
  reversal journal; self-reversal and double-reversal are blocked.
- Account currency is immutable after any ledger entry, hold or settlement exists.
- Audit events are immutable (no UPDATE/DELETE).

### 4.4 Payment lifecycle constraints

- Core identity fields (reference, user, accounts, amount, currency, provider name,
  idempotency key) are immutable.
- `provider_reference` may be set once and never changed.
- `SUCCEEDED` requires `succeeded_at` and a real POSTED ledger journal.
- Non-succeeded payments cannot claim a journal or `succeeded_at`.
- `FAILED` requires `failed_at`; `CANCELLED` requires `cancelled_at`.
- Payment currency must match target and clearing accounts; clearing accounts must be
  `SYSTEM_CLEARING` or `SYSTEM_TREASURY`.
- Valid terminal transitions are enforced; terminal payments reject incompatible
  out-of-order transitions.

### 4.5 Webhook event protections

- Unique `(provider_name, external_event_id)` prevents duplicate event rows.
- Signed snapshot fields (`provider_name`, `external_event_id`, `event_type`,
  `provider_reference`, amount, currency, event timestamp, payload hash, payload,
  `created_at`) are immutable.
- `processing_status` is terminal in `PROCESSED`/`IGNORED`; `PROCESSED` requires
  `processed_at`.
- Payload hash must be 64 characters (SHA-256 hex); amounts must be positive when set.
- Processed events cannot be deleted.

### 4.6 Notification outbox constraints

- Identity fields are immutable; `attempt_count` must be between 0 and `max_attempts`.
- `SENT` requires `sent_at`; non-SENT rows must not have `sent_at`.
- A `FAILED` row is either retry-scheduled (`next_retry_at` set, no
  `dead_lettered_at`) or terminal (`next_retry_at` NULL, `dead_lettered_at` set).
- Terminal rows are excluded from claims via `dead_lettered_at IS NULL`.

### 4.7 Worker lease and dead-letter safeguards

- Claiming is a single atomic statement with `FOR UPDATE SKIP LOCKED`; it increments
  `attempt_count`, sets `processing_started_at` and `locked_until`.
- `notification_outbox_lock_consistency_chk` requires both lease timestamps to be set
  or both NULL.
- Completion requires the original `attempt_count` and `dead_lettered_at IS NULL`, so
  stale workers cannot overwrite newer state.
- The final-attempt sweep atomically dead-letters expired leases with
  `attempt_count >= max_attempts`, clears lease fields, preserves attempt limits and
  logs a warning per recovered row.
- Indexes support claims (`status, next_retry_at, locked_until`) and retry scans
  (`status, next_retry_at` where not dead-lettered).

---

## 5. Executable Backend Startup

Commands below are copied from the current package manifests.

### 5.1 Commands

From the repository root:

```bash
# Install once
npm install

# Development (compile + run)
npm run dev --workspace @fincore/backend

# Production-style build and start
npm run build --workspace @fincore/backend
npm start --workspace @fincore/backend

# Quality checks
npm run typecheck --workspace @fincore/backend
npm run prisma:validate --workspace @fincore/backend
npm run prisma:generate --workspace @fincore/backend
npm run prisma:migrate:deploy --workspace @fincore/backend
npm test --workspace @fincore/backend
```

From `apps/backend`:

```bash
npm run build        # tsc -p tsconfig.build.json → dist/
npm start            # node --enable-source-maps dist/main.js
npm run dev          # build then run
npm run typecheck    # tsc --noEmit (src + tests)
npm test             # vitest run
```

Implementation details:

- `src/main.ts` calls `startServer()` exactly once, guarded by a direct-execution check
  (`import.meta.url` vs `process.argv[1]`). Importing the module has no side effects.
- `src/index.ts` exposes `startServer()`: loads validated config, creates Prisma and
  Express, calls `app.listen(...)`, starts the worker **inside the listen callback**,
  and registers `SIGINT`/`SIGTERM` handlers that stop the worker, close the HTTP server
  and disconnect Prisma.
- The built output uses ESM with source maps; `dist/` is Git-ignored and is not present
  at handoff (run `npm run build` before `npm start`).

### 5.2 Required environment variables

Validated by `apps/backend/src/config/env.ts`:

| Variable | Requirement / default |
| --- | --- |
| `DATABASE_URL` | Required; PostgreSQL connection string |
| `JWT_ACCESS_SECRET` | Required; ≥ 32 characters |
| `JWT_REFRESH_SECRET` | Required; ≥ 32 characters and different from the access secret |
| `PAYMENT_WEBHOOK_SECRET` | Required; ≥ 32 characters, non-placeholder, sufficient entropy |
| `NODE_ENV` | `development` \| `test` \| `production`; default `development` |
| `LOG_LEVEL` | `debug` \| `info` \| `warn` \| `error`; default `info` |
| `BACKEND_PORT` | Default `4000` |
| `JWT_ACCESS_TTL` | Default `15m` |
| `JWT_REFRESH_TTL` | Default `7d` |
| `CORS_ALLOWED_ORIGINS` | Comma-separated; default `http://localhost:3000` |
| `PAYMENT_WEBHOOK_REPLAY_WINDOW_SECONDS` | 30–3600; default `300` |
| `NOTIFICATION_WORKER_ENABLED` | `true`/`false`; default `true` |
| `NOTIFICATION_WORKER_POLL_INTERVAL_MS` | 100–3,600,000; default `5000` |
| `NOTIFICATION_WORKER_BATCH_SIZE` | 1–500; default `25` |
| `NOTIFICATION_WORKER_LEASE_MS` | 1000–3,600,000; default `60000` |
| `NOTIFICATION_WORKER_BACKOFF_BASE_MS` | 100–3,600,000; default `1000` |
| `NOTIFICATION_WORKER_BACKOFF_MAX_MS` | 1000–86,400,000 and ≥ base; default `300000` |
| `NOTIFICATION_WORKER_DELIVERY_TIMEOUT_MS` | 100–300,000; default `10000` |

`.env.example` additionally documents Redis, analytics, LLM and AI settings that are
**not consumed by current backend code** (Redis is unused; AI is not implemented).
The template contains placeholders only.

### 5.3 Database prerequisites

1. PostgreSQL 16 reachable at `DATABASE_URL`.
2. Apply migrations with `npm run prisma:migrate:deploy --workspace @fincore/backend`.
3. Generate the Prisma client with `npm run prisma:generate --workspace @fincore/backend`
   (or during `npm install` if configured locally).
4. Seed reference currencies/accounts as required by tests or manual use; the test
   suites create their own fixtures and truncate tables between tests.

Local development in the project documentation uses port `5433` when `5432` is busy;
`docker-compose.yml` defaults to `5432`. The exact local test connection string used in
prior validation was:

```text
postgresql://fincore_user:replace_with_local_postgres_password@127.0.0.1:5433/fincore_dev?schema=public
```

This is a local placeholder credential, not a production secret.

### 5.4 Worker configuration and lifecycle

- Worker runs in the backend process; no Redis or separate queue service.
- `NOTIFICATION_WORKER_ENABLED=false` disables it without affecting HTTP startup.
- The worker starts only after the HTTP server begins listening.
- Graceful shutdown waits for an in-flight batch, clears the poll timer, then closes
  HTTP and Prisma.
- A force-kill leaves leases that are recovered after expiry; final-attempt leases are
  swept into terminal dead-letter state.

---

## 6. Testing and Validation Baseline

### 6.1 Previously reported backend results

These figures are the **latest reported results**, not tests re-executed for this
handoff. Test counts were independently confirmed by counting `it(...)` declarations in
the current test files.

| Suite | File | Tests |
| --- | --- | --- |
| API | `apps/backend/tests/api.integration.test.ts` | 14 |
| Database | `apps/backend/tests/database.integration.test.ts` | 32 |
| Payments | `apps/backend/tests/payments.integration.test.ts` | 17 |
| Transfers | `apps/backend/tests/transfers.integration.test.ts` | 12 |
| Notifications | `apps/backend/tests/notifications.integration.test.ts` | 16 |
| Startup | `apps/backend/tests/startup.integration.test.ts` | 1 |
| **Total** | 6 suites | **92** |

Run with a real PostgreSQL instance:

```bash
DATABASE_URL="postgresql://fincore_user:replace_with_local_postgres_password@127.0.0.1:5433/fincore_dev?schema=public" \
  npm test --workspace @fincore/backend
```

### 6.2 Other reported validation

Previously reported as passing:

- `prisma validate` — schema valid.
- `prisma migrate status` — 10 migrations found, schema up to date.
- `tsc --noEmit` — clean.
- `eslint .` — clean.
- `prettier --check` — clean.
- `docker-compose config` — valid configuration.
- Full backend suite: 92/92 passing.

### 6.3 Python tests

- `apps/analytics-service/tests/test_calculations.py`: 7 test functions.
- `apps/analytics-service/tests/test_risk_api.py`: 4 test functions.
- pytest + HTTPX are configured in `pyproject.toml`. The latest pytest execution report
  is not stored in the repository (see §10).

### 6.4 Validation status language

- "Passing" above means **reported by the implementation sessions**, not verified by
  this handoff.
- Future sessions must not repeat these numbers as new evidence without running the
  suites.
- CI currently does **not** run backend integration tests (see §7).

---

## 7. Known Limitations

This is the authoritative limitations list. Do not describe FinCore as production-ready.

### 7.1 Payments

- The payment rail is `MOCK_SANDBOX` only; no live provider is integrated.
- `SandboxMockPaymentProvider` keeps idempotency state in memory. Recreating the
  provider loses that cache; deterministic `SBX-<referenceId>` recovery proves local
  determinism only, not real-provider deduplication.
- No cancellation, refund, payout or status-sync public API.
- The M1 `settlement_records` table is not used by the payment flow.
- Out-of-order terminal-state conflicts are surfaced as webhook failures; no automatic
  compensating ledger workflow exists.
- `PaymentStatus.CREATED`/`PROCESSING` and `WebhookProcessingStatus.IGNORED` are
  reserved without a full workflow.
- `NotificationEventType.PAYMENT_REVERSED` exists but no current flow enqueues it.

### 7.2 Notifications

- Only `MockNotificationAdapter` exists; it sends no real email/SMS and performs no
  network I/O.
- Delivery is **at-least-once**, not exactly-once. A crash after provider acceptance
  but before completion can deliver twice after lease expiry.
- No dead-letter inspection, replay API, operator UI or alerting.
- No scheduled reconciliation/retry job outside the in-process worker.
- Every backend instance runs a worker; database leasing prevents duplicate claims, but
  there is no separate worker fleet, leader election or supervision.
- No provider credentials, templating, bounce handling or delivery receipts.

### 7.3 Reconciliation

- A read-only admin reconciliation endpoint and service exist today:
  `GET /api/v1/admin/reconciliation` returns the current comparison report and
  `POST /api/v1/admin/reconciliation/run` recomputes it on demand (both `ADMIN` and
  `RISK_ANALYST`). The run endpoint appends an audit event but does not mutate payments,
  webhooks or ledger state.
- The service loads all payments/webhooks into memory; the endpoint is **not paginated**
  and not suitable for large datasets.
- No persisted report history, no scheduled reconciliation job, and no automated repair
  workflow.
- No provider settlement-file ingestion or comparison.
- Discrepancy categories exist, but there is no operator resolution workflow.
- Dead-letter inspection and replay endpoints are **not implemented**; notification
  operator access is database-only (see §2.6).

### 7.4 Identity and security

- No MFA, account lockout or login rate limiting.
- Redis is not used by backend code despite being provisioned; no distributed rate
  limiting or lock hints.
- The analytics service does not enforce `INTERNAL_SERVICE_TOKEN` (the variable is
  documented but no middleware consumes it); it is also not wired into backend calls.
- No AI retrieval authorization, prompt-injection guards, or human-approval workflow in
  code yet; those remain design requirements.
- OpenAPI is published but there is no automated contract-drift validation.
- No secret-scanning tool is actually executed in CI; only `.gitignore` and manual
  checks exist.

### 7.5 Platform, AI and frontend

- Frontend is a boundary placeholder only; no Next.js app, pages, components or
  TanStack Query providers exist.
- No LLM/embedding provider adapter, RAG pipeline, prompt registry or agent workflow.
- `pgvector` and similarity indexing are deferred; AI tables are metadata-only.
- Transfers do not call the FastAPI risk service inline.
- The FastAPI service is rule-based; it is not a trained ML model.
- No internal service-to-service authentication is implemented.

### 7.6 Operations

- Docker Compose only provisions PostgreSQL and Redis; there are no application
  Dockerfiles or full-stack containers.
- CI runs formatting, lint, typecheck and Python compile only. It does **not** run
  Vitest Supertest suites, database migrations, pytest, Docker builds or secret scans.
- No metrics, tracing backend, dashboards or alerting. Observability is structured logs
  plus `/health` and `/ready`.
- No backup/restore scripts, point-in-time recovery drill, deployment manifests, TLS
  termination, incident scripts or post-mortem process.
- No MCP/read-only tool server (Assessment 08 AI extension). The read-only
  reconciliation admin endpoints exist, but dead-letter inspection/replay endpoints and
  paginated/persisted reconciliation reporting do not.

---

## 8. Remaining Implementation Roadmap

The approved milestone plan continues as follows. Assessment numbers refer to the 15
handbook assessments; AI extensions remain part of each assessment.

### 8.1 M4 Stage C — Reconciliation

**Goal:** Complete Assessment 08 reconciliation and operational recovery.

- Keep and extend the existing read-only `GET /api/v1/admin/reconciliation` and
  `POST /api/v1/admin/reconciliation/run` endpoints/service rather than duplicating them.
- Add pagination/filtering and bounded memory use to reconciliation.
- Persist reconciliation runs/reports and discrepancies (or document a retention model),
  and expose retrieval of persisted reports.
- Add scheduled reconciliation (without introducing unnecessary non-durable state).
- Define repair/replay workflows for mismatches, duplicates and orphan events, with
  audit events and human approval where financial state changes.
- Add operator-facing dead-letter inspection/replay APIs and corresponding UI surfaces.
- Tests: pagination, discrepancy persistence, scheduled runs, repair idempotency,
  authorization, and financial-state safety.
- **Assessments:** 08 (primary), 12, 14 (reconciliation runbook input).

### 8.2 M4 Stage D — MCP tools and AI-assisted capabilities

**Goal:** Satisfy the Assessment 08 AI extension and AI foundations for 02–07.

- Implement least-privilege, schema-validated, read-only MCP-compatible tools (transfer
  status, sandbox payment event inspection, policy lookup).
- Enforce server-side RBAC and prohibit autonomous ledger writes.
- Add a provider-agnostic LLM adapter with deterministic mock mode, timeouts, retries,
  structured output validation and graceful degradation.
- Add retrieval authorization, evidence citations, prompt-injection defenses and
  human-in-the-loop approval for consequential actions.
- **Assessments:** 08 AI extension; supports 02, 04, 05, 06, 07 extensions.

### 8.3 M5 — Customer frontend and dashboards

**Goal:** Assessment 01.

- Implement the Next.js App Router application, Tailwind styling and TanStack Query.
- Customer login, wallet balances, ledger history, transfer initiation with
  `Idempotency-Key`, transfer status and error/loading/unauthorized states.
- Operator views and reconciliation/dead-letter dashboards where appropriate.
- AI copilot panel with citations, human-approval modals and disabled/unavailable
  fallback.
- Component tests and Playwright E2E flows.
- **Assessments:** 01 (primary), 13 (UI-facing contracts), 12 (E2E).

### 8.4 M6 — Comprehensive testing, containerization, Git governance and CI/CD

**Goal:** Assessments 09–13.

- Multi-stage Dockerfiles for frontend, backend and analytics; non-root users, health
  checks, dependency ordering, network segmentation and AI runtime profiles.
- CI: `npm ci`, formatting, lint, typecheck, real PostgreSQL service, migrations,
  all Vitest suites, pytest, dependency audit, secret scan, OpenAPI validation,
  container build checks and evaluation datasets.
- Git governance: PR template, CODEOWNERS, branch protection, Conventional Commits and
  versioned prompts/agent definitions.
- Complete ledger/payment testing strategy, coverage reporting and AI evaluation
  harness.
- Publish and validate complete OpenAPI 3.1 contracts (including error envelopes,
  idempotency headers, pagination and AI/tool contracts).
- **Assessments:** 09, 10, 11, 12, 13.

### 8.5 M7 — Secure deployment, recovery, incident simulation and final submission

**Goal:** Assessments 14–15 and final delivery.

- Deployment hardening, TLS, strict config, least-privilege runtime.
- Backup/restore and point-in-time recovery drills with ledger invariants verified.
- Observability: metrics, tracing, correlation dashboards and PII-redacted AI telemetry.
- Financial incident simulations (webhook storm, DB contention/outage, reconciliation
  mismatch, provider timeout) with documented runbooks and blameless post-mortems.
- Bounded read-only incident triage agent with human approval.
- Final submission evidence: test reports, container health output, restore drills,
  incident post-mortems and updated traceability matrix.
- **Assessments:** 14, 15.

### 8.6 Immediate next steps for the next session

1. Review this handoff and confirm it matches the approved scope.
2. Decide whether to commit the approved M4 Stage A/B tree (no commit exists yet).
3. Update the stale traceability matrix statuses and milestone numbering (do not edit
   applied migrations or business code during that documentation pass).
4. Begin M4 Stage C with pagination and persisted reconciliation.

---

## 9. Mandatory Working Rules for Future Sessions

These rules are binding for every future OpenCode/ChatGPT session on this repository.

1. **Preserve all approved implementation.** M0–M3 and M4 Stages A/B are approved; do not
   rewrite or simplify them without explicit authorization.
2. **Never reset, stash, discard or overwrite existing work** — including untracked
   files — without explicit user authorization. Inspect first.
3. **Never edit previously applied migrations.** Use new, additive, forward-only
   migrations. The ten migrations listed in §4.1 are applied.
4. **Inspect the actual source before proposing changes.** Do not rely on summaries,
   stale documentation, or assumptions about file contents.
5. **Run real PostgreSQL integration tests for financial integrity.** Do not substitute
   mocks for database trigger/transaction behavior.
6. **Clearly distinguish MOCK, stub and real integrations** in code, documentation,
   reviews and final reports.
7. **Never claim tests, builds or deployments succeeded without evidence.** Cite the
   command and observed output; mark unrun checks as not run.
8. **Stop after each milestone for independent ChatGPT review.** Do not continue into
   the next milestone without approval.
9. **Do not commit until explicitly approved.** Keep changes uncommitted and reviewable
   when instructed.
10. **Maintain milestone timing.** For every milestone/session record start time,
    allocation, elapsed time, remaining time and variance (see template below).

### 9.1 Timing record template

No authoritative timing log exists in the repository. Future sessions must create one.

> **Overall completion target (seven hours):** A **seven-hour overall project completion
> target** was communicated earlier by the project owner. It remains ambiguous whether
> those seven hours meant the **total project duration** (from initial start) or the
> **remaining duration** at the time the target was stated. This document does **not**
> resolve that ambiguity and does **not** invent elapsed or remaining time. Until the
> owner clarifies, record both interpretations explicitly rather than silently choosing
> one. Milestone-level time tracking below remains mandatory either way.

| Milestone / session | Start time | Allocation | Elapsed | Remaining | Variance | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| M0 | not recorded in repo | — | — | — | — | completed/approved |
| M1 | not recorded in repo | — | — | — | — | completed/approved |
| M2 | not recorded in repo | — | — | — | — | completed/approved |
| M3 | not recorded in repo | — | — | — | — | completed/approved |
| M4 Stage A | not recorded in repo | — | — | — | — | completed/approved |
| M4 Stage B | not recorded in repo | — | — | — | — | completed/approved |
| M4 Stage C | — | — | — | — | — | next |

### 9.2 Change-safety checklist before any edit

- [ ] `git rev-parse HEAD` recorded.
- [ ] `git status --porcelain=v1` recorded.
- [ ] Confirmed nothing staged unless intentionally staged.
- [ ] Confirmed all untracked files are understood and preserved.
- [ ] Read the target files and the relevant migrations/tests.
- [ ] Chosen additive migrations only.
- [ ] Planned real-PostgreSQL tests for financial behavior.
- [ ] Identified whether the change touches approved M0–M4 code.
- [ ] Stopping point and review request defined.

---

## 10. Handoff Verification and Unverified Facts

### 10.1 Facts verified in this document

- **HEAD:** `a965758dbbfee973972cb46b2da897c1fb7ba53e` on `main`; message as stated.
- **Working tree:** 12 modified files, 20 untracked files including this handoff
  (19 before it existed; 32 paths total), nothing staged, M4 Stage A/B uncommitted.
- **Migration count:** exactly 10 migration directories, from
  `20261209144503_init_financial_ledger` through
  `20261210020000_add_notification_dead_letter_marker`; file contents inspected.
- **Schema:** 17 models and 20 enums in `apps/backend/prisma/schema.prisma`.
- **Routes:** 20 OpenAPI paths covering the mounted auth, customer, admin, account,
  transaction, transfer, payment, webhook, reconciliation, health and readiness routes.
- **Startup:** `src/main.ts` direct-execution guard; `startServer()` called exactly once
  in executable code; worker starts inside `app.listen`; scripts `build`, `start`,
  `dev` exist in `apps/backend/package.json`.
- **Tests:** 14 + 32 + 17 + 12 + 16 + 1 = 92 test declarations across six files.
- **Stage B corrections:** final-attempt recovery sweep, immutable `dead_lettered_at`
  terminal state, stale-completion guard, executable entry point, build config and
  startup test are all present.
- **Secrets:** the archive packaging scan previously found no real secrets; only
  `.env.example` (placeholders) is present.

### 10.2 Facts that could not be verified

1. **Approval dates, reviewer identities and written review artifacts** for M0–M4B are
   not stored in the repository. Approval is recorded from the project owner's
   statement.
2. **Historical test execution evidence** (timestamps, raw output, coverage) is not
   stored. The 92-test result and tool validations are previously reported only.
3. **Python pytest results** are not stored; only source test counts were verified.
4. **Docker Compose validation** was previously reported; it was not re-run for this
   handoff.
5. **`prisma migrate status` “up to date”** was previously reported; the handoff verified
   the 10 migration directories but did not connect to the database.
6. **Traceability matrix drift:** the detailed rows for Assessments 02, 04, 05, 06, 07
   still say "Not Started" (or use older milestone numbering) even though those
   capabilities are now approved. The summary index and §1.7 supersede those rows; the
   matrix should be corrected in a documentation pass.
7. **OpenAPI/implementation drift** is not automatically checked; the spec was inspected
   but not validated against a live server.
8. **`INTERNAL_SERVICE_TOKEN` enforcement** is documented but no consuming code was
   found. This is recorded as a limitation, not as implemented security.
9. **Real notification or payment provider behavior** cannot be verified because only
   mock/sandbox adapters exist.
10. **Deployment, backup/restore and incident-response readiness** are not implemented
    and were not tested.

### 10.3 Repository state statement

- This document was created at `docs/project-status/handoff.md`.
- **No application source code was modified** during its creation.
- **No Git commit was created**, nothing was staged, and no reset/stash/discard was
  performed.
- The working tree remains the approved, uncommitted M4 Stage A/B state described in
  §3.
