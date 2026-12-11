# FinCore — Service Ownership & Boundaries

> **Status, 10 December 2026.** This document mixes built and planned parts. Not implemented yet: Redis use of any kind (the container runs but nothing connects to it), backend calls to the analytics service, Tailwind CSS, operator screens, and all AI features. Payment and notification providers are mocks. FinCore has no public deployment and no HTTPS.

## 1. Service Ownership Matrix

| Service / Component        | Location                                               | Stack                                                               | Primary Responsibility                                                                                                                                                                                              | Data Ownership                                                                                                                                                                                 |
| -------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Frontend UI**            | `apps/frontend` (`@fincore/frontend`)                  | Next.js App Router, React, TypeScript, Tailwind CSS, TanStack Query | Customer wallet dashboard, transfer initiation UI, transaction history, operator views, AI-assisted UX (explanations, draft assistance, human approval prompts).                                                    | None (ephemeral client cache via TanStack Query only).                                                                                                                                         |
| **Backend Business API**   | `apps/backend` (`@fincore/backend`)                    | Node.js, Express.js, TypeScript, Prisma ORM                         | Authentication & RBAC, account/wallet lifecycle, double-entry ledger engine, transfer consistency, idempotency enforcement, sandbox payment & webhook orchestration, audit logging, AI gateway & authorization.     | **Sole Authoritative Writer** to PostgreSQL core financial tables (`users`, `accounts`, `ledger_journals`, `ledger_entries`, `transfers`, `idempotency_keys`, `audit_logs`, `payment_events`). |
| **Analytics & AI Service** | `apps/analytics-service` (`fincore-analytics-service`) | Python 3.13, FastAPI, Pydantic, pytest, HTTPX (`uv`)                | Deterministic `Decimal` financial calculations (fees, interest, FX/rounding, reconciliation math), risk scoring & velocity rules, knowledge/embedding pipelines, FastAPI retrieval & bounded agentic orchestration. | Derived/analytical artifacts only (risk assessments, versioned embeddings/chunks, evaluation datasets). Never mutates authoritative ledger balances.                                           |
| **PostgreSQL 16**          | `docker-compose.yml` (`postgres`)                      | PostgreSQL 16 Alpine                                                | Durable ACID system of record for financial state, audit logs, and retrieval metadata.                                                                                                                              | Authoritative persistent store.                                                                                                                                                                |
| **Redis 7**                | `docker-compose.yml` (`redis`)                         | Redis 7 Alpine                                                      | Rate limiting, short-lived cache, distributed lock hints, and retry-safe asynchronous job queues.                                                                                                                   | Ephemeral / reconstructible operational state only.                                                                                                                                            |

## 2. Inter-Service Communication Rules

1. **Frontend → Backend (`HTTP/REST JSON`, `/api/v1/*`)**
   - Authenticated with short-lived access tokens and refresh rotation (Assessment 04).
   - Every mutating financial request requires an `Idempotency-Key` header.
   - OpenAPI 3.1 contract is authoritative and validated in CI (Assessment 13).

2. **Backend → Analytics Service (`Internal HTTP/JSON`)**
   - Authenticated with an internal service token (`INTERNAL_SERVICE_TOKEN`) and request correlation ID (`X-Request-Id`).
   - Caller identity and authorization scope (`actorId`, `role`, `allowedAccountIds`) are passed explicitly by Backend so Analytics/AI retrieval cannot leak cross-tenant data.
   - Strict timeouts and circuit-breaking ensure Backend financial operations degrade gracefully if Analytics/AI is slow or unavailable.

3. **Backend ↔ Sandbox Payment & Notification Providers**
   - Outbound calls use sandbox endpoints with explicit idempotency keys and bounded retries.
   - Inbound webhooks require cryptographic HMAC signature verification (`PAYMENT_WEBHOOK_SECRET`), timestamp replay checks, and deduplication before applying state transitions.

## 3. Repository Structure & Deviation Notes

The repository follows the Milestone 0 proposed monorepo layout without structural deviations:

- JavaScript/TypeScript packages (`apps/frontend`, `apps/backend`) are managed via **npm workspaces** at the root `package.json`, sharing `tsconfig.base.json`, `eslint.config.mjs`, and `.prettierrc.json`.
- The Python service (`apps/analytics-service`) is isolated in its own directory with `pyproject.toml` managed via **`uv`**, keeping Python dependencies and virtual environments cleanly separated from Node.js.
- Documentation is organized under `docs/{architecture,assessments,security,environment}` for clear reviewer navigation.
