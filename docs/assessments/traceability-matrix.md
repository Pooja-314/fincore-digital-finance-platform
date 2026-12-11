# FinCore — Assessment Traceability Matrix (Assessments 01–15)

> **Governance Note:** This traceability matrix maps all **15 mandatory assessments** and their integrated **AI & Agentic Engineering extensions** from the official **FinCore Project 02 Assessment Handbook**. AI extensions are integrated engineering requirements within each respective assessment—not separate assessments or separate scoring categories.

## Milestone Roadmap Overview

| Milestone       | Scope                                                                                             | Assessments Covered                                       |
| --------------- | ------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| **Milestone 0** | Repository foundation, service boundaries, architecture & traceability docs, tooling, CI baseline | Foundation for 01–15 (baseline governance for 09, 10, 11) |
| **Milestone 1** | Core data model, double-entry ledger, identity & authorization, core REST APIs                    | 03, 04, 02                                                |
| **Milestone 2** | Python financial calculations & FastAPI risk/retrieval service                                    | 05, 06                                                    |
| **Milestone 3** | Transfer consistency engine                                                                       | 07                                                        |
| **Milestone 4** | Sandbox payment/webhook hardening, notification outbox, MCP/tool workflows & customer frontend    | 01, 08                                                    |
| **Milestone 5** | Containerized stack, Git governance, secure CI/CD, comprehensive testing & API contracts          | 09, 10, 11, 12, 13                                        |
| **Milestone 6** | Secure deployment & recovery, observability, and financial incident simulation                    | 14, 15                                                    |

---

## Summary Index

**Status labels:** `IMPLEMENTED` means code or documentation exists; `TESTED` names evidence actually executed; `PARTIALLY VERIFIED` means only some acceptance criteria have evidence; `NOT VERIFIED` marks checks not run or blocked; `DEFERRED` marks intentionally outstanding scope. One assessment can carry several labels.

| #   | Official Assessment Title             | Integrated AI & Agentic Engineering Extension   | Planned Milestone | Current Status                                                                                                                                            |
| --- | ------------------------------------- | ----------------------------------------------- | ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 01  | Financial customer frontend           | AI-assisted user experience                     | Milestone 4       | IMPLEMENTED (customer and staff UI); TESTED (11 unit/contract tests, 22 browser checks on a mock API); NOT VERIFIED (real backend); DEFERRED (AI copilot) |
| 02  | Financial REST APIs                   | LLM-backed APIs and orchestration               | Milestone 2       | IMPLEMENTED; TESTED (contract drift, access control); DEFERRED (Redis readiness, LLM orchestration)                                                       |
| 03  | Double-entry ledger database          | AI-ready data models, embeddings, and retrieval | Milestone 1       | IMPLEMENTED; TESTED (32 isolated PostgreSQL integration tests); PARTIAL (AI metadata); DEFERRED (pgvector, concurrent overdraft)                          |
| 04  | Financial identity and authorization  | AI security, privacy, and responsible access    | Milestone 2       | IMPLEMENTED; TESTED (access control, login auditing); 14 API tests not rerun; DEFERRED (MFA, shared limits, AI)                                           |
| 05  | Python financial calculations         | Python AI data and knowledge pipelines          | Milestone 3       | IMPLEMENTED; TESTED (9 calculation tests); PARTIAL; DEFERRED (AI pipelines)                                                                               |
| 06  | FastAPI risk analytics                | FastAPI model and retrieval service             | Milestone 3       | IMPLEMENTED; TESTED (15 HTTP/calculation tests, image, live health/token checks); PARTIALLY VERIFIED; DEFERRED (retrieval)                                |
| 07  | Transfer consistency engine           | Stateful agentic workflows                      | Milestone 3       | IMPLEMENTED; TESTED (12 isolated transfer/reversal integration tests, including concurrency)                                                              |
| 08  | Payment and notification integrations | Tool calling and MCP integration                | Milestone 4       | IMPLEMENTED; TESTED (17 payment, 16 notification, 3 dead-letter, 30 reconciliation DB tests); DEFERRED (MCP/C2-C5)                                        |
| 09  | Containerized financial stack         | Containerized AI runtime                        | Milestone 5       | IMPLEMENTED; TESTED (images built, 5 services healthy); NOT VERIFIED (new hardening not started yet)                                                      |
| 10  | Git and change governance             | Versioned prompts and agent definitions         | Milestone 5       | IMPLEMENTED (PR template, CODEOWNERS); NOT VERIFIED (branch protection); DEFERRED (prompt versioning)                                                     |
| 11  | Secure financial CI/CD                | AI CI/CD quality gates                          | Milestone 5       | IMPLEMENTED (workflow with separate audit job); NOT VERIFIED (no known run); 8 audit findings remain                                                      |
| 12  | Ledger and payment testing            | AI evaluation and regression testing            | Milestone 5       | TESTED (161 backend, 16 analytics, 11 frontend without a database; 22 browser checks on a mock API); NOT VERIFIED (database rerun, CI)                    |
| 13  | Financial API contracts               | AI and agent API documentation                  | Milestone 5       | IMPLEMENTED; TESTED (OpenAPI lint, drift tests, Postman smoke folder); NOT VERIFIED (response bodies)                                                     |
| 14  | Secure deployment and recovery        | Production AI observability                     | Milestone 6       | TESTED (local synthetic restore drill, 26/26); NOT VERIFIED (production recovery, operator scripts); NOT IMPLEMENTED (HTTPS deployment)                   |
| 15  | Financial incident simulation         | Agentic incident response                       | Milestone 6       | TESTED (local synthetic drill, 26/26; post-mortem written); NOT IMPLEMENTED (alerting, AI triage)                                                         |

---

## Detailed Assessment Traceability (01–15)

### 01. Financial customer frontend

- **Exact Official Title:** `01. Financial customer frontend`
- **Objective from the Handbook:** Build a responsive, accessible, type-safe customer and operator web interface for wallet management, transaction history, transfers, and account insights using Next.js App Router, React, TypeScript, Tailwind CSS, and TanStack Query.
- **Important Implementation Requirements:**
  - Server/client component separation in Next.js App Router; zero direct DB/secret exposure.
  - TanStack Query for server state caching, optimistic/invalidated balance refreshes, and loading/error states.
  - Client-side validation mirroring backend rules, idempotency key generation on transfer forms, and clear synthetic/sandbox environment indicators.
- **Acceptance Criteria:**
  - Customers can authenticate, view wallet balances and ledger history, initiate transfers, and inspect transfer status.
  - Proper handling of API errors, validation failures, loading states, and unauthorized redirects.
- **AI & Agentic Engineering Extension (`AI-assisted user experience`):**
  - Integrate an AI-assisted financial copilot panel (spending/ledger explanations, transfer draft assistance, grounded citations) with explicit human-in-the-loop confirmation modals before any consequential action and graceful UI fallback when AI is disabled/unavailable.
- **Relevant Architectural Components:** `apps/frontend` (`@fincore/frontend`), `@fincore/backend` `/api/v1/*`.
- **Dependencies on Other Assessments:** 02, 04, 07, 13.
- **Planned Implementation Milestone:** Milestone 4.
- **Testing & Verification Strategy:** React Testing Library + Vitest/Jest component tests; Playwright end-to-end flows covering login, transfer submission, AI assistant rendering, human-approval dialog, and AI-unavailable fallback.
- **Required Submission Evidence:** Working Next.js UI, component & E2E test reports, screenshots/walkthrough of core wallet flows and AI-assisted UX with human approval gate.
- **Current Status:** `Customer application (sign-in, registration, dashboard, wallets, ledger entries, transfers with confirmation and receipt, simulated deposits, activity) and staff console (service status, live reconciliation, saved runs, dead letters, platform activity) implemented with Next.js, Tailwind CSS, TanStack Query, React Hook Form and Zod. Type checks, lint, production build, 11 unit/contract tests and 22 browser checks pass; the browser checks use a mock API (apps/frontend/e2e), so the screens have not been verified against the real backend. The AI copilot is not implemented.`

---

### 02. Financial REST APIs

- **Exact Official Title:** `02. Financial REST APIs`
- **Objective from the Handbook:** Design and implement the primary Express.js + TypeScript REST API exposing versioned, validated, and observable endpoints for wallets, ledger queries, transfers, and operational health.
- **Important Implementation Requirements:**
  - Versioned `/api/v1/*` routes, strict request/response schema validation, standardized error envelopes, pagination/filtering, correlation IDs, structured JSON logging, and `/health` + `/ready` endpoints.
  - Clean layered architecture (routes → controllers → services → repositories/Prisma).
- **Acceptance Criteria:**
  - All core endpoints return accurate HTTP status codes, validated JSON payloads, and consistent error responses.
  - Health and readiness endpoints accurately verify PostgreSQL and Redis connectivity.
- **AI & Agentic Engineering Extension (`LLM-backed APIs and orchestration`):**
  - Expose backend-orchestrated LLM endpoints (e.g., transaction Q&A, dispute draft generation) routed through a provider-agnostic adapter with structured input/output validation, bounded timeouts/retries, deterministic mock mode, and graceful degradation.
- **Relevant Architectural Components:** `apps/backend` (`@fincore/backend`), PostgreSQL, Redis, `fincore-analytics-service`.
- **Dependencies on Other Assessments:** 03, 04.
- **Planned Implementation Milestone:** Milestone 1.
- **Testing & Verification Strategy:** Supertest + Jest/Vitest API integration tests covering happy paths, validation errors, pagination, health/readiness, and LLM mock/timeout degradation tests.
- **Required Submission Evidence:** Express route/service code, integration test results, structured log samples, and verified `/health` + `/ready` responses.
- **Current Status:** `Core REST APIs implemented. Route/response contracts were reviewed against source; the primary OpenAPI 3.1 contract was extended for notification dead-letter inspection and parses as YAML. LLM orchestration remains deferred; no live backend calls were made in this session.`

---

### 03. Double-entry ledger database

- **Exact Official Title:** `03. Double-entry ledger database`
- **Objective from the Handbook:** Model and implement a PostgreSQL + Prisma double-entry accounting database guaranteeing mathematical balance invariants, immutability, precision, and full auditability.
- **Important Implementation Requirements:**
  - Normalized schema for accounts/wallets, ledger journals, append-only ledger entries, transfers, idempotency keys, and audit logs.
  - Integer minor-unit monetary storage (`BIGINT`) with ISO-4217 currency codes; `CHECK` constraints preventing negative customer balances and enforcing balanced journals; immutability enforcement preventing `UPDATE`/`DELETE` on posted ledger rows.
  - Reversal journal pattern (`original_journal_id`) rather than destructive edits.
- **Acceptance Criteria:**
  - Every posted journal satisfies $\sum \text{debits} = \sum \text{credits}$ per currency.
  - Attempted mutation/deletion of posted ledger entries or negative-balance overdrafts are rejected at the database layer.
- **AI & Agentic Engineering Extension (`AI-ready data models, embeddings, and retrieval`):**
  - Extend schema with tenant/owner-scoped retrieval document chunks, metadata (`source_version`, `access_scope`), embedding storage (`pgvector` or isolated retrieval tables), and AI audit/approval tables without storing raw secrets or unmasked PII.
- **Relevant Architectural Components:** `apps/backend/prisma/schema.prisma`, PostgreSQL 16.
- **Dependencies on Other Assessments:** None (foundational data layer).
- **Planned Implementation Milestone:** Milestone 1.
- **Testing & Verification Strategy:** Prisma migration verification, database constraint/trigger tests, double-entry invariant verification tests, and tenant-scoped retrieval query tests.
- **Required Submission Evidence:** Prisma schema, reproducible SQL migrations, ERD/schema documentation, and passing DB invariant test output.
- **Current Status:** `Implemented & Verified in Milestone 1 + Remediation Passes 1–3 (PostgreSQL 16.16 migrations 20261209144503_init_financial_ledger, 20261209150000_harden_posted_journal_immutability, 20261209151500_harden_ledger_update_currency_and_reversal_integrity, and 20261209152500_protect_account_currency_across_holds_and_settlements applied from clean DB; 32 integration tests passing against real PostgreSQL covering schema, DRAFT->POSTED lifecycle, deferred balanced-journal trigger, multi-currency balancing, INSERT/UPDATE/DELETE validation & immutability, FOR SHARE locking across ledger entries/holds/settlements, account currency immutability across all financial records including concurrent race serialization, reversal lifecycle integrity, audit trail, and tenant-scoped AI metadata. Outstanding: pgvector similarity index deferred to Milestone 2 / Assessments 05–06; concurrent overdraft locking belongs to Assessment 07)`.

---

### 04. Financial identity and authorization

- **Exact Official Title:** `04. Financial identity and authorization`
- **Objective from the Handbook:** Implement strong authentication, role-based access control (RBAC), object-level ownership enforcement, and audit logging across all financial operations.
- **Important Implementation Requirements:**
  - Strong password hashing (Argon2id/bcrypt), signed short-lived JWT access tokens + hashed revocable refresh tokens, account lockout/rate limiting via Redis.
  - Roles (`CUSTOMER`, `SUPPORT`, `RISK_ANALYST`, `ADMIN`) with strict BOLA/IDOR checks so users can only access/debit their own accounts.
  - Immutable audit trail for authentication events, privilege changes, and sensitive actions.
- **Acceptance Criteria:**
  - Unauthenticated requests are rejected (`401`); unauthorized cross-account or cross-role requests are rejected (`403`).
  - Token rotation, revocation, and rate-limiting protections work as specified.
- **AI & Agentic Engineering Extension (`AI security, privacy, and responsible access`):**
  - Enforce database-level tenant/role isolation on all AI retrieval queries, prompt-injection input/output guards, PII redaction before external model calls, least-privilege tool authorization, and mandatory human approval for consequential AI-proposed actions.
- **Relevant Architectural Components:** `apps/backend`, Redis 7, PostgreSQL 16, `apps/analytics-service` (internal auth).
- **Dependencies on Other Assessments:** 03.
- **Planned Implementation Milestone:** Milestone 1.
- **Testing & Verification Strategy:** Supertest security test suite covering auth flows, token revocation, RBAC matrix, BOLA/IDOR attempts, prompt-injection defense cases, and cross-tenant retrieval isolation tests.
- **Required Submission Evidence:** Auth/RBAC middleware & policy code, security test results, and audit log verification samples.
- **Current Status:** `Core auth/RBAC remains implemented. JWT secrets now reject common placeholders and low-entropy values; process-local login throttling is 5 attempts per IP per 15-minute window. Customer queries now fail closed and failed logins are audited, with tests. MFA, distributed lockout, and AI-specific controls remain deferred.`

---

### 05. Python financial calculations

- **Exact Official Title:** `05. Python financial calculations`
- **Objective from the Handbook:** Build a deterministic, high-precision Python financial calculation library using `decimal.Decimal` for fees, interest, currency conversion/rounding, transaction splits, and ledger reconciliation math.
- **Important Implementation Requirements:**
  - Zero IEEE-754 `float` usage in monetary formulas; explicit `Decimal` contexts and rounding rules (`ROUND_HALF_EVEN` or contract-defined rounding).
  - Pure, side-effect-free calculation functions with strict Pydantic input/output models and edge-case validation (zero/negative amounts, extreme precision, currency mismatches).
- **Acceptance Criteria:**
  - Calculations match exact reference test vectors to the minor unit with zero rounding drift across multi-party splits and reconciliation aggregates.
- **AI & Agentic Engineering Extension (`Python AI data and knowledge pipelines`):**
  - Implement deterministic Python document chunking, sanitization/PII-masking, metadata tagging, and versioned embedding/indexing pipelines feeding the retrieval store with reproducible mock embeddings for tests.
- **Relevant Architectural Components:** `apps/analytics-service` (`app/calculations/`, `app/pipelines/`).
- **Dependencies on Other Assessments:** 03 (for data contracts).
- **Planned Implementation Milestone:** Milestone 2.
- **Testing & Verification Strategy:** `pytest` unit & property-based/parameterized tests covering rounding edge cases, reconciliation invariants, and knowledge pipeline sanitization/chunking determinism.
- **Required Submission Evidence:** Python calculation and pipeline modules, comprehensive `pytest` report with coverage.
- **Current Status:** `Existing Decimal calculation library retained; 9 calculation tests passed in this workstream, including added precision/tolerance/invalid-input cases. AI document pipelines remain deferred.`

---

### 06. FastAPI risk analytics

- **Exact Official Title:** `06. FastAPI risk analytics`
- **Objective from the Handbook:** Implement the bounded FastAPI service for transaction risk scoring, velocity/anomaly analysis, financial calculation APIs, and operational health checks.
- **Important Implementation Requirements:**
  - FastAPI application with strict Pydantic v2 request/response schemas, internal service authentication (`INTERNAL_SERVICE_TOKEN`), correlation ID propagation, structured logging, and `/health` + `/ready` endpoints.
  - Deterministic rule-based and statistical risk scoring (amount thresholds, velocity spikes, unusual patterns) returning explainable risk factors and decisions (`ALLOW`, `REVIEW`, `BLOCK`).
- **Acceptance Criteria:**
  - FastAPI endpoints validate all payloads, enforce internal authentication, and return deterministic risk evaluations within defined latency budgets.
- **AI & Agentic Engineering Extension (`FastAPI model and retrieval service`):**
  - Expose provider-agnostic LLM/embedding inference and authorized RAG retrieval endpoints returning structured Pydantic outputs with mandatory evidence citations (`source_id`, `version`, `snippet`) and deterministic mock provider support.
- **Relevant Architectural Components:** `apps/analytics-service`, PostgreSQL (read/retrieval), configurable LLM provider.
- **Dependencies on Other Assessments:** 03, 04, 05.
- **Planned Implementation Milestone:** Milestone 2.
- **Testing & Verification Strategy:** `pytest` + `httpx` async API tests verifying risk scoring rules, auth rejection, retrieval tenant-scoping, structured output schemas, and mock LLM provider behavior.
- **Required Submission Evidence:** FastAPI service implementation, OpenAPI schema export, `pytest`/`httpx` test report.
- **Current Status:** `Internal token authentication is required for analytics API routes, using constant-time comparison; health/readiness remain public. Analytics OpenAPI 3.1 parses. All 15 HTTP/calculation tests pass on Python 3.13.11 in a separate Windows environment and the Linux container; live container health/readiness returned 200, unauthenticated sample access returned 401, and an authenticated request returned four synthetic rows. The pre-existing Python 3.13.1 virtual environment still hangs in asyncio and was not replaced. Retrieval remains deferred.`

---

### 07. Transfer consistency engine

- **Exact Official Title:** `07. Transfer consistency engine`
- **Objective from the Handbook:** Build the atomic, idempotent, concurrency-safe transfer engine coordinating risk checks, explicit transfer state transitions, double-entry posting, and reversal support.
- **Important Implementation Requirements:**
  - Mandatory `Idempotency-Key` enforcement with request-hash validation and safe replay.
  - Deterministic account lock ordering (`SELECT ... FOR UPDATE`) inside PostgreSQL transactions to prevent deadlocks and double-spend under concurrent load.
  - Explicit state machine (`INITIATED → PENDING_RISK → AUTHORIZED → POSTED | FAILED`, `POSTED → REVERSED`) with atomic audit recording.
- **Acceptance Criteria:**
  - Under high concurrent transfer contention against the same wallet, total debits never exceed available balance and ledger balances remain 100% consistent.
  - Replaying an `Idempotency-Key` never double-debits.
- **AI & Agentic Engineering Extension (`Stateful agentic workflows`):**
  - Implement a bounded stateful agentic workflow (e.g., LangGraph or equivalent state machine) for flagged/disputed transfers—performing read-only context gathering, risk synthesis, and pausing at a persistent `PENDING_HUMAN_APPROVAL` checkpoint before any reversal or release is executed by `@fincore/backend`.
- **Relevant Architectural Components:** `apps/backend`, `apps/analytics-service`, PostgreSQL 16, Redis 7.
- **Dependencies on Other Assessments:** 02, 03, 04, 06.
- **Planned Implementation Milestone:** Milestone 3.
- **Testing & Verification Strategy:** Concurrency stress tests (parallel transfer race tests), idempotency replay/conflict tests, state-transition negative tests, and stateful workflow checkpoint/resume + human-approval tests.
- **Required Submission Evidence:** Transfer engine & workflow code, concurrency and idempotency test logs, state-transition verification results.
- **Current Status:** `All 12 transfer/reversal database integration tests pass against the isolated fincore_test database, including idempotency, overdraft, reversal, and concurrency cases. Transaction acquisition now allows up to 10 seconds under contention; each test recreates its app to isolate the process-local login limiter.`

---

### 08. Payment and notification integrations

- **Exact Official Title:** `08. Payment and notification integrations`
- **Objective from the Handbook:** Integrate simulated sandbox payment rails (deposit/payout/settlement webhooks) and asynchronous customer notifications using retry-safe, idempotent Redis-backed background jobs.
- **Important Implementation Requirements:**
  - Sandbox-only payment adapter with explicit simulated status labeling, outbound idempotency keys, HMAC-verified inbound webhook ingestion, replay protection, and webhook event deduplication.
  - Redis-backed async workers for notifications and settlement reconciliation with bounded exponential backoff and dead-letter queues.
- **Acceptance Criteria:**
  - Duplicate or out-of-order webhooks are handled idempotently without double-crediting.
  - Transient sandbox/notification failures retry safely and surface in dead-letter diagnostics if exhausted.
- **AI & Agentic Engineering Extension (`Tool calling and MCP integration`):**
  - Expose least-privilege, schema-validated tool definitions and an MCP-compatible read-only tool server (e.g., lookup transfer status, inspect sandbox payment event, fetch policy rules) with server-side RBAC enforcement and strict prohibition on autonomous ledger writes.
- **Relevant Architectural Components:** `apps/backend`, Redis 7, `apps/analytics-service`, sandbox provider adapters.
- **Dependencies on Other Assessments:** 02, 04, 07.
- **Planned Implementation Milestone:** Milestone 4.
- **Testing & Verification Strategy:** Supertest webhook signature/replay/deduplication tests, job retry & DLQ tests, and MCP/tool-calling authorization & schema-validation tests.
- **Required Submission Evidence:** Sandbox adapter, webhook handler, worker code, MCP/tool registry, and passing integration test output.
- **Current Status:** `Stage A + Stage B + Stage C1 remain intact. The read-only, role-protected dead-letter route omits payload, deduplication key, and raw provider error and caps pages at 10000. Isolated PostgreSQL tests pass: 17 payment/webhook, 16 notification-worker, 3 dead-letter route, and 30 reconciliation cases. Staff roles have global read access consistent with the current RBAC model. Scheduled runs, dead-letter replay, settlement-file ingestion, remediation workflows, MCP, and a real notification adapter remain deferred (C2-C5).`

---

### 09. Containerized financial stack

- **Exact Official Title:** `09. Containerized financial stack`
- **Objective from the Handbook:** Containerize all FinCore services (Frontend, Backend, Analytics, PostgreSQL, Redis) with multi-stage Dockerfiles, non-root users, health checks, and reproducible Docker Compose orchestration.
- **Important Implementation Requirements:**
  - Minimal, deterministic multi-stage Dockerfiles for `@fincore/frontend`, `@fincore/backend`, and `fincore-analytics-service`.
  - Non-root runtime users, explicit `HEALTHCHECK` directives, dependency ordering (`condition: service_healthy`), and network segmentation between public ingress and internal data/analytics services.
- **Acceptance Criteria:**
  - Entire stack boots cleanly via `docker-compose up` with all services reaching healthy status and passing end-to-end smoke checks.
- **AI & Agentic Engineering Extension (`Containerized AI runtime`):**
  - Support containerized AI runtime configuration via Compose profiles (switching cleanly between deterministic `mock`, local OpenAI-compatible runtime container, or external hosted endpoint) with resource/memory limits and zero baked-in API keys.
- **Relevant Architectural Components:** `docker-compose.yml`, service `Dockerfile`s, `.dockerignore`.
- **Dependencies on Other Assessments:** 01, 02, 06, 08.
- **Planned Implementation Milestone:** Milestone 5 (DB/Redis baseline created in Milestone 0).
- **Testing & Verification Strategy:** `docker-compose config` validation, container build checks, healthcheck startup verification, and containerized smoke tests.
- **Required Submission Evidence:** Dockerfiles, `docker-compose.yml`, container health verification output.
- **Current Status:** `Backend, frontend, and analytics images built sequentially. The isolated fincore-local Compose project runs PostgreSQL, Redis, backend, analytics, and frontend healthy; local HTTP checks returned 200 for frontend /, backend /health and /ready, and analytics /health and /ready. Analytics token checks returned 401 without a token and 200 with the configured local token. Compose does not apply migrations; all 12 migrations were applied manually only after verifying the new fincore-local_fincore_postgres_data volume and fincore_test database identity.`

---

### 10. Git and change governance

- **Exact Official Title:** `10. Git and change governance`
- **Objective from the Handbook:** Enforce clean Git history, conventional commits, branch protection discipline, PR templates, code ownership, and auditable change management suitable for regulated financial engineering.
- **Important Implementation Requirements:**
  - Conventional Commit history (`feat`, `fix`, `chore`, `docs`, `test`, `refactor`, `ci`, `security`).
  - `CODEOWNERS`, PR review checklist template (including financial integrity & security checks), and strict exclusion of secrets/artifacts.
- **Acceptance Criteria:**
  - Repository history is clean, atomic, traceable to assessments, and free of leaked secrets or generated junk.
- **AI & Agentic Engineering Extension (`Versioned prompts and agent definitions`):**
  - Store all system prompts, tool schemas, agent graph definitions, and evaluation datasets as versioned files in Git with semantic version identifiers, changelog notes, and PR review rules (`CODEOWNERS`).
- **Relevant Architectural Components:** `.git`, `.github/`, `docs/`, versioned `prompts/` & `agents/` directories (added in AI milestones).
- **Dependencies on Other Assessments:** None (continuous across all milestones).
- **Planned Implementation Milestone:** Milestone 5 (baseline initialized in Milestone 0).
- **Testing & Verification Strategy:** Commit message convention checks, `git log` / `git status` audit, secret scan verification, and prompt-version schema validation.
- **Required Submission Evidence:** Git commit log, PR template, `CODEOWNERS`, and versioned prompt/agent registry.
- **Current Status:** `Existing Git/main and Conventional Commit foundations remain. A pull request template was added. CODEOWNERS was added; GitHub enforces it only with branch protection, which is not confirmed. Prompt/agent versioning remains pending.`

---

### 11. Secure financial CI/CD

- **Exact Official Title:** `11. Secure financial CI/CD`
- **Objective from the Handbook:** Build an automated GitHub Actions CI/CD pipeline enforcing linting, strict typechecking, unit/integration tests, dependency vulnerability auditing, secret scanning, and container build validation.
- **Important Implementation Requirements:**
  - Least-privilege workflow `permissions`, pinned action versions, deterministic installs (`npm ci`, `uv sync --frozen`), SAST/dependency audit, secret scanning, and PostgreSQL/Redis service containers for integration tests.
- **Acceptance Criteria:**
  - Failing tests, type errors, lint violations, high-severity vulnerabilities, or leaked secrets block merge automatically.
- **AI & Agentic Engineering Extension (`AI CI/CD quality gates`):**
  - Add automated CI quality gates validating prompt/agent schemas, running deterministic AI evaluation datasets against the mock provider, and blocking merges on structured-output regressions or safety/prompt-injection test failures.
- **Relevant Architectural Components:** `.github/workflows/*.yml`.
- **Dependencies on Other Assessments:** 09, 10, 12.
- **Planned Implementation Milestone:** Milestone 5 (baseline `.github/workflows/ci.yml` created in Milestone 0).
- **Testing & Verification Strategy:** Triggering CI on PRs and verifying pass/fail gate behavior across JS/TS, Python, security, and AI eval jobs.
- **Required Submission Evidence:** Workflow YAML files and verified CI execution logs.
- **Current Status:** `CI now includes frontend contract/session checks, database-free backend unit tests, Prisma schema validation, production npm audit, locked Python sync, pytest, and a test-report artifact. Dependency auditing is now a separate job, and jobs were added for the full suite on an isolated fincore_test database, the recovery drill, and image builds. No run has been confirmed. The PostCSS and Next.js audit findings are resolved by a lockfile correction. Remaining findings: 5 production packages, all high (Zod, Prisma, and Prisma dependencies); the full tree adds 3 Vitest-related packages, for 8 total (5 high, 1 moderate, 2 critical). Deployment/container CI remains pending.`

---

### 12. Ledger and payment testing

- **Exact Official Title:** `12. Ledger and payment testing`
- **Objective from the Handbook:** Achieve thorough, automated verification across unit, API integration, database concurrency, Python calculation, and browser end-to-end test suites.
- **Important Implementation Requirements:**
  - Jest/Vitest + Supertest for backend APIs and ledger invariants; React Testing Library + Playwright for frontend E2E; `pytest` + HTTPX for Python calculations and FastAPI.
  - Explicit tests for double-entry balancing, concurrent transfers, idempotency replay/conflict, webhook deduplication, and reversal accounting.
- **Acceptance Criteria:**
  - All test suites pass reproducibly in local and CI environments with documented coverage and zero flaky mocks hiding real DB transaction bugs.
- **AI & Agentic Engineering Extension (`AI evaluation and regression testing`):**
  - Maintain versioned golden evaluation datasets testing groundedness (citation presence), numeric accuracy against ledger figures, prompt-injection resistance, tool-authorization denial, and schema conformance using the deterministic mock provider.
- **Relevant Architectural Components:** Test suites across `apps/frontend`, `apps/backend`, `apps/analytics-service`, and `evals/`.
- **Dependencies on Other Assessments:** 01–08.
- **Planned Implementation Milestone:** Milestone 5 (incremental tests written during Milestones 1–4).
- **Testing & Verification Strategy:** Full automated test execution across all workspaces plus AI eval harness scoring report.
- **Required Submission Evidence:** Complete test suites, coverage reports, concurrency test logs, and AI evaluation regression report.
- **Current Status:** `The complete backend suite passed 136/136 tests across 11 files against the isolated test database, before later code changes; it has not been rerun. The frontend unit and contract tests pass 11/11. Analytics HTTP and calculation tests passed 15/15 under Python 3.13.11 (one Starlette deprecation warning). Twenty-two browser checks pass against a mock API, not the real backend. CI was not run.`

---

### 13. Financial API contracts

- **Exact Official Title:** `13. Financial API contracts`
- **Objective from the Handbook:** Publish and enforce machine-readable OpenAPI 3.1 contracts for Backend REST APIs and FastAPI analytics endpoints, including error schemas, idempotency headers, and versioning rules.
- **Important Implementation Requirements:**
  - OpenAPI 3.1 specifications covering authentication, request/response schemas, monetary minor-unit conventions, `Idempotency-Key` headers, pagination, and standardized error codes.
  - Automated contract validation ensuring implementation does not drift from documented schemas.
- **Acceptance Criteria:**
  - OpenAPI specs lint cleanly, match live Express/FastAPI endpoints, and enable clear developer/reviewer inspection.
- **AI & Agentic Engineering Extension (`AI and agent API documentation`):**
  - Document AI endpoints, structured output schemas, citation formats, MCP tool contracts, human-approval state transitions, timeout/degradation contracts, and prompt version headers.
- **Relevant Architectural Components:** `docs/contracts/` (OpenAPI specs), `apps/backend`, `apps/analytics-service`.
- **Dependencies on Other Assessments:** 02, 06, 07, 08.
- **Planned Implementation Milestone:** Milestone 5.
- **Testing & Verification Strategy:** OpenAPI schema linting and automated contract tests against live Express & FastAPI test servers.
- **Required Submission Evidence:** OpenAPI YAML/JSON specs, contract validation logs, and AI/tool contract docs.
- **Current Status:** `Backend OpenAPI 3.1 contract was extended for dead-letter inspection; standalone analytics OpenAPI 3.1 was added. Both YAML documents parse and basic paths/security metadata were checked; both now pass Redocly, and tests fail if routes or login requirements drift. A Postman collection was added. Response bodies are not validated automatically.`

---

### 14. Secure deployment and recovery

- **Exact Official Title:** `14. Secure deployment and recovery`
- **Objective from the Handbook:** Establish production-ready deployment hardening, configuration validation, backup/restore procedures, ledger reconciliation runbooks, and full-stack observability.
- **Important Implementation Requirements:**
  - Strict startup environment validation (fail-fast on missing/weak secrets), TLS/security headers, database backup & point-in-time recovery scripts/runbooks, and automated ledger reconciliation checks.
  - Metrics, structured logs, correlation tracing, and health/readiness probes across all services.
- **Acceptance Criteria:**
  - Verified backup and restore drill recovers PostgreSQL with intact ledger invariants; reconciliation reports zero discrepancies.
- **AI & Agentic Engineering Extension (`Production AI observability`):**
  - Instrument AI calls with structured telemetry: provider/model name, prompt version, latency, token usage, fallback/degradation counts, human-approval queue metrics, and policy/guardrail block counts (with strict PII redaction).
- **Relevant Architectural Components:** Infrastructure scripts, `docs/runbooks/`, Backend & Analytics telemetry modules.
- **Dependencies on Other Assessments:** 09, 11, 12.
- **Planned Implementation Milestone:** Milestone 6.
- **Testing & Verification Strategy:** Backup/restore drill execution, reconciliation verification test, fail-fast config tests, and AI telemetry log/metric inspection.
- **Required Submission Evidence:** Deployment & recovery runbooks, verified restore drill output, observability dashboards/log samples.
- **Current Status:** `Added guarded PostgreSQL backup and new-database restore scripts plus a recovery runbook. PowerShell static parsing passed. On 10 December 2026 a local drill on a disposable synthetic database passed 26/26 checks: the restored tables matched the backup, the ledger balanced, and the API was ready 8.886 seconds after the loss. Reconciliation reported no critical findings and one expected warning, so the zero-discrepancy criterion is not strictly met. The operator scripts themselves were not run, and this does not prove production recovery. Evidence: docs/incidents/evidence/recovery-drill-20261210T161448Z.json; analysis: docs/incidents/2026-12-10-recovery-drill-post-mortem.md. Production deployment, observability, point-in-time recovery, and recovery objectives remain pending.`

---

### 15. Financial incident simulation

- **Exact Official Title:** `15. Financial incident simulation`
- **Objective from the Handbook:** Execute realistic, controlled financial incident drills (e.g., duplicate webhook storm, database contention/outage, reconciliation mismatch, provider timeout) and document structured incident response and post-mortems.
- **Important Implementation Requirements:**
  - Repeatable simulation scripts triggering controlled failure scenarios against the synthetic stack.
  - Verification that data integrity invariants hold throughout each failure and recovery, accompanied by blameless post-mortem documentation and corrective actions.
- **Acceptance Criteria:**
  - Every simulated incident is detected via observability/health checks, contained without corrupting ledger state, recovered using documented runbooks, and reconciled to zero balance drift.
- **AI & Agentic Engineering Extension (`Agentic incident response`):**
  - Provide a bounded, read-only incident triage agent that correlates structured logs, health metrics, failed job queues, and runbooks to produce a cited incident summary and recommended remediation plan—requiring explicit human operator approval before any remediation command or reversal is executed.
- **Relevant Architectural Components:** Incident simulation scripts, `apps/analytics-service` (triage workflow), `apps/backend`, `docs/incidents/`.
- **Dependencies on Other Assessments:** 07, 08, 12, 14.
- **Planned Implementation Milestone:** Milestone 6.
- **Testing & Verification Strategy:** Live/automated execution of incident scenarios with post-incident ledger reconciliation assertions and agentic triage output evaluation.
- **Required Submission Evidence:** Simulation scripts, execution logs, reconciliation proof, agentic triage report, and incident post-mortem documents.
- **Current Status:** `Added a synthetic file-only authentication incident timeline script and triage runbook. That script has not been run. A separate duplicate-webhook and database-loss drill was run locally with synthetic data on 10 December 2026 and passed 26/26 checks: 50 simultaneous duplicates credited the customer once, and the one transfer lost after the backup was posted once when resent. The post-mortem is docs/incidents/2026-12-10-recovery-drill-post-mortem.md. Alerting, time to detect, provider timeouts, and AI triage are not covered.`
