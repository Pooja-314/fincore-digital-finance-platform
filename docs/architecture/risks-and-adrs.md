# FinCore — Risks, Technical Decisions & Architecture Decision Records (ADRs)

## 1. Key Implementation Risks & Mitigations

| Risk ID  | Category            | Risk Description                                                                                           | Likelihood / Impact | Planned Mitigation                                                                                                                                                                                                  |
| -------- | ------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **R-01** | Financial Integrity | **Double-spend / race conditions** under concurrent wallet transfers.                                      | High / Critical     | Row-level locking (`SELECT ... FOR UPDATE` in deterministic account-ID order) inside PostgreSQL transactions, plus non-negative balance `CHECK` constraints and concurrency integration tests (Assessment 07 & 12). |
| **R-02** | Financial Integrity | **Floating-point rounding drift** in fees, splits, or balances.                                            | Medium / Critical   | Store amounts as integer minor units (`BIGINT`) or exact `NUMERIC` in PostgreSQL; enforce `decimal.Decimal` in Python (Assessment 05) and ban IEEE-754 floats in financial math.                                    |
| **R-03** | Reliability         | **Duplicate payment execution** from client retries or repeated sandbox webhooks.                          | High / High         | Mandatory `Idempotency-Key` table with payload hash verification; unique `(provider, external_event_id)` webhook deduplication (Assessment 07 & 08).                                                                |
| **R-04** | Architecture        | **Split-brain financial state** if both Express and FastAPI write to ledger tables.                        | Medium / High       | Enforce single-writer rule: `@fincore/backend` is the sole writer to core financial tables; `fincore-analytics-service` is read/compute-only for balances.                                                          |
| **R-05** | AI Security         | **Prompt injection or unauthorized tool invocation** causing data leakage or unintended financial actions. | Medium / Critical   | Database-enforced tenant/role filtering before retrieval, strict server-side tool authorization, schema validation, and mandatory human approval for consequential actions.                                         |
| **R-06** | AI Reliability      | **LLM provider outage, latency spikes, or vendor lock-in** breaking core flows or CI tests.                | High / Medium       | Provider-agnostic OpenAI-compatible client, deterministic mock provider for CI/testing, strict timeouts/retries, and graceful degradation so core wallet/ledger flows stay online.                                  |
| **R-07** | Operations          | **Accidental secret leakage** into Git history or logs.                                                    | Medium / High       | `.gitignore` exclusions, placeholder-only `.env.example`, automated secret scanning in CI (Assessment 11), and central log redaction.                                                                               |

---

## 2. Architecture Decision Records (ADRs)

### ADR-001: Single-Repository Polyglot Monorepo (`npm workspaces` + `uv`)

- **Status:** Accepted (Milestone 0)
- **Context:** FinCore requires Next.js (TS), Express/Prisma (TS), and FastAPI/Pydantic (Python) with shared governance, CI, and documentation.
- **Decision:** Organize all services in one Git repository using `npm workspaces` for `apps/frontend` and `apps/backend` (sharing root TypeScript, ESLint, and Prettier configs) and `uv` (`pyproject.toml`) for `apps/analytics-service`.
- **Consequences:** Enables atomic cross-service commits, unified OpenAPI/traceability governance, and clean CI pipelines while keeping Node and Python dependency trees isolated.

### ADR-002: Express as Sole Authoritative Writer to PostgreSQL Financial Tables

- **Status:** Accepted (Milestone 0)
- **Context:** Both Node.js (`apps/backend`) and Python (`apps/analytics-service`) participate in transaction flows (e.g., risk scoring before transfer posting).
- **Decision:** Only `@fincore/backend` mutates authoritative financial tables (`accounts`, `ledger_journals`, `ledger_entries`, `transfers`). `fincore-analytics-service` returns deterministic calculations, risk scores, and AI recommendations via typed HTTP responses.
- **Consequences:** Eliminates dual-writer schema drift, simplifies Prisma migration ownership, and centralizes ACID transaction boundaries and audit logging.

### ADR-003: Double-Entry Immutable Ledger with Integer Minor Units

- **Status:** Accepted (Milestone 0)
- **Context:** Simple mutable balance columns cannot provide auditability, reconciliation, or tamper-evident accounting history.
- **Decision:** Model all financial movements as balanced, append-only double-entry journals (`debits == credits` per currency) using integer minor units (`BIGINT`) in PostgreSQL and `decimal.Decimal` in Python calculations. Corrections use reversal journals rather than `UPDATE`/`DELETE`.
- **Consequences:** Slightly more complex write path, but guarantees mathematical auditability, exact reconciliation, and compliance with standard FinTech accounting invariants.

### ADR-004: Strict TypeScript Baseline Across JS/TS Workspaces

- **Status:** Accepted (Milestone 0)
- **Context:** Financial APIs and UI state are sensitive to `undefined` indexing, optional property ambiguity, and implicit `any`.
- **Decision:** Enforce `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `noImplicitReturns`, and `typescript-eslint` strict type-checked rules in `tsconfig.base.json` and `eslint.config.mjs`.
- **Consequences:** Catches boundary and nullability defects at compile time before runtime tests execute.

### ADR-005: Provider-Agnostic AI Adapter with Deterministic Mock Provider & Human Approval Gate

- **Status:** Accepted (Milestone 0)
- **Context:** The handbook requires AI & Agentic extensions across all 15 assessments while keeping the system testable, provider-independent, and safe for financial operations.
- **Decision:** Standardize on an OpenAI-compatible provider abstraction supporting hosted models, local models, and a deterministic mock provider for automated tests/CI. Enforce schema validation, authorized retrieval, bounded execution, and mandatory human approval for consequential actions.
- **Consequences:** Prevents vendor lock-in, makes CI deterministic and cost-free, and ensures AI cannot autonomously execute unauthorized financial mutations.

### ADR-006: Containerized PostgreSQL 16 & Redis 7 Baseline via Docker Compose

- **Status:** Accepted (Milestone 0)
- **Context:** Local workstations may lack native `psql` or `redis-cli` installations, and CI/developer environments must match production-like versions.
- **Decision:** Provision PostgreSQL 16 Alpine and Redis 7 Alpine via root `docker-compose.yml` with explicit health checks and named volumes. Full multi-service containerization (including Frontend, Backend, Analytics, and AI runtime) will expand this baseline in Assessment 09.
- **Consequences:** Reproducible local infrastructure from day one with zero host database pollution.
