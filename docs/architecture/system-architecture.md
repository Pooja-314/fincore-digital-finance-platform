# FinCore — System Architecture

> **Status, 10 December 2026.** This document mixes built and planned parts. Not implemented yet: Redis use of any kind (the container runs but nothing connects to it), backend calls to the analytics service, Tailwind CSS, operator screens, and all AI features. Payment and notification providers are mocks. FinCore has no public deployment and no HTTPS.

## 1. Purpose & Simulation Scope

FinCore is a simulated Digital Wallet, Ledger, and Payment Processing Platform designed to satisfy all 15 mandatory assessments and their integrated AI & Agentic Engineering extensions from the **FinCore Project 02 Assessment Handbook**.

- **Simulation Boundary:** FinCore uses synthetic financial data and sandbox provider integrations exclusively. It never processes real funds or handles real banking credentials.
- **Architectural Focus:** Financial correctness, double-entry ledger integrity, strict trust boundaries, provider-agnostic AI governance, and end-to-end testability.

## 2. High-Level Component Architecture

```mermaid
flowchart LR
    User["Customer / Operator Browser"] -->|HTTP, local only| FE["@fincore/frontend\n(Next.js App Router, React, TS, Tailwind, TanStack Query)"]
    FE -->|"/api/v1 (JWT / Session)"| BE["@fincore/backend\n(Node.js, Express, TS, Prisma ORM)"]
    BE -->|"ACID Transactions (Sole Writer)"| PG[("PostgreSQL 16\nSystem of Record")]
    BE -->|"Planned: cache, rate limits"| RD[("Redis 7")]
    BE -->|"Planned: internal HTTP"| PY["fincore-analytics-service\n(Python 3, FastAPI, Pydantic)"]
    BE -->|"Mock adapters & signed webhooks"| PAY["Sandbox Payment &\nNotification Providers"]
    PY -->|"Planned: LLM calls"| LLM["Configurable LLM Provider\n(Mock / Local / Hosted)"]
    PY -.->|"Planned: retrieval"| PG
```

### Core Architectural Invariants

1. **Next.js (`apps/frontend`)** is strictly the user interface layer. It consumes versioned REST APIs from Express and never accesses PostgreSQL, Redis, or secret credentials directly.
2. **Express (`apps/backend`)** is the primary business API and the **sole authoritative writer** to financial tables in PostgreSQL.
3. **FastAPI (`apps/analytics-service`)** is a bounded processing, risk analytics, calculation, and AI retrieval/orchestration service. It never directly mutates authoritative wallet or ledger balances.
4. **PostgreSQL 16** is the single system of record for accounts, wallets, double-entry ledger journals/entries, transfers, idempotency records, audit logs, and retrieval metadata.
5. **Redis 7** supports ephemeral caching, rate limiting, idempotency lock hints, and asynchronous job queues. Redis is never treated as durable financial state.
6. **No Duplicated Authoritative Data:** Services do not maintain shadow copies of balances or ledger truth. Read models or caches are always derivable from PostgreSQL.
7. **Transactional Atomicity:** Any operation that must succeed or fail together (e.g., debit + credit journal entries + transfer state update + outbox/audit record) executes inside a single PostgreSQL transaction.
8. **Retry-Safe, Idempotent Background Jobs:** Asynchronous workers (sandbox payment dispatch, webhook processing, notification delivery, reconciliation, embedding indexing) enforce idempotency keys and bounded retries with dead-letter handling.
9. **Operational Readiness & Structured Logging:** Every service exposes `/health` (liveness) and `/ready` (dependency readiness) endpoints and emits structured JSON logs with correlation/request IDs and strict PII/secret redaction.

## 3. Provider-Agnostic AI & Agentic Architecture Principles

> **Design only, not implemented.** FinCore has no AI assistant, LLM calls, retrieval, AI tools, or approval workflow yet. This section describes the intended design.

AI and Agentic capabilities are integrated across FinCore's assessments as first-class engineering extensions—not bolt-on demos.

### 3.1 Provider Abstraction

- All LLM and embedding calls route through a provider-agnostic adapter supporting any **OpenAI-compatible** endpoint (hosted cloud models, local runtimes such as Ollama/vLLM, or a deterministic **mock provider** for CI and automated tests).
- Provider selection, model names, base URLs, timeouts, and retry budgets are environment-configured (`LLM_PROVIDER`, `LLM_BASE_URL`, `LLM_CHAT_MODEL`, `LLM_EMBEDDING_MODEL`, `LLM_REQUEST_TIMEOUT_MS`, `LLM_MAX_RETRIES`).

### 3.2 Bounded Agentic Execution

- Multi-step AI workflows (dispute triage, transfer anomaly explanation, incident response) use explicit stateful graphs (e.g., LangGraph or equivalent bounded state machines) with strict maximum step counts, per-step timeouts, and bounded retries.
- Every LLM/agent input and output is validated against strict schemas (Zod in TypeScript, Pydantic in Python). Unstructured or schema-invalid model output is rejected or safely retried.

### 3.3 Grounded Retrieval & Evidence References

- Retrieval-augmented responses query only records authorized for the caller's `tenant_id` / `user_id` and role.
- Responses include structured evidence citations (e.g., ledger entry IDs, policy document version IDs, risk event IDs) so every claim is verifiable.

### 3.4 Safety, Tool Authorization & Human-in-the-Loop

- **Least-Privilege Tool Access:** Tools exposed to models (including MCP tools) are read-only by default and explicitly scoped to the authenticated principal's permissions.
- **Prompt-Injection Defenses:** System prompts are separated from untrusted user/document data; tool arguments are re-validated against server-side authorization rules regardless of model output.
- **Human Approval for Consequential Actions:** Any action that mutates financial state, triggers a reversal/refund, freezes an account, or exceeds `AI_HUMAN_APPROVAL_THRESHOLD_MINOR_UNITS` requires an explicit human approval step with an immutable audit trail.
- **Graceful Degradation:** When `AI_FEATURES_ENABLED=false` or the upstream LLM provider is unavailable/timed out, all core wallet, ledger, and payment workflows continue operating normally without failure.

### 3.5 Versioning & Evaluation Governance

- Prompts, system instructions, tool schemas, and agent graph definitions are versioned in Git alongside code.
- Versioned evaluation datasets and deterministic regression tests run in CI against the mock provider (and optionally live/staging providers) to catch schema regressions, hallucinated figures, or policy violations.
