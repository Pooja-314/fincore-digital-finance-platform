# FinCore — Digital Wallet, Ledger & Payment Processing Platform

FinCore is a simulated digital finance platform built as an independent monorepo satisfying the 15 mandatory assessments and their AI & Agentic Engineering extensions defined in the **FinCore Project 02 Assessment Handbook**.

> **Safety & Simulation Notice:** FinCore operates exclusively on synthetic financial data and sandbox integrations. It never processes real funds or stores real banking credentials.

## Problem

Moving money between accounts goes wrong in quiet ways: a retry pays twice, two requests spend the same balance, a webhook arrives twice, or the books stop balancing. FinCore shows how to prevent each of these with database guarantees instead of hope.

## Key features

- Double-entry ledger: the database rejects an unbalanced or edited posted journal
- Transfers that are atomic, idempotent and safe under concurrent spending
- Payments settled by signed webhooks, deduplicated by event and payload hash
- Reconciliation that compares payments, webhooks and journals in one consistent snapshot
- Risk rules and reports in a separate Python service, and a documentation-grounded assistant

**Demonstration video:** not published yet. The recording script is in [docs/demo-script.md](docs/demo-script.md); add the YouTube link here after uploading.

## Local Stack

Docker Compose can build and run the frontend, backend, analytics service, PostgreSQL, and Redis. Copy `.env.example` to `.env`, replace every `replace_with_...` value with a unique local value, and keep the PostgreSQL password consistent in `POSTGRES_PASSWORD` and `DATABASE_URL`. Generate secrets with `openssl rand -hex 32`; never reuse them across environments or commit `.env`. Run this stack with the isolated Compose project name shown below. `docker-compose.yml` also sets that name as the default. Its project-scoped volumes are separate from the `fincore` project and from other local databases. The frontend API origin is compiled into the browser bundle; set `NEXT_PUBLIC_FINCORE_API_URL` before building if it is not `http://localhost:4000`.

Compose does not apply Prisma migrations. Use only the isolated `fincore-local` development database and verify its container and volume before applying migrations. Published development ports bind to loopback.

## Repository Layout

```text
FinCore/
├── .github/workflows/          # GitHub Actions CI baseline
├── apps/
│   ├── frontend/               # Next.js App Router, React, TypeScript, TanStack Query
│   ├── backend/                # Node.js, Express, TypeScript, Prisma ORM (Primary Business API)
│   └── analytics-service/      # Python 3, FastAPI, Pydantic, pytest (Risk, Calculations)
├── docs/
│   ├── architecture/           # System architecture, service ownership, DB principles, risks & ADRs
│   ├── assessments/            # 15-assessment traceability matrix with AI & Agentic extensions
│   ├── security/               # Security architecture, trust boundaries, AI safety controls
│   └── environment/            # Dependency verification report & local setup
├── .env.example                # Safe placeholder-only environment template
├── docker-compose.yml          # Local PostgreSQL 16 and Redis 7 infrastructure with health checks
├── eslint.config.mjs           # Root strict TypeScript ESLint configuration
├── package.json                # npm workspaces root
└── tsconfig.base.json          # Shared strict TypeScript compiler configuration
```

## Implementation Status

Implementation spans all 15 assessment workstreams, but completion and verification vary by assessment. The authoritative status, test evidence, and deferred work are maintained in the [assessment traceability matrix](docs/assessments/traceability-matrix.md). Core financial flows use synthetic data and sandbox/mock integrations; database-backed checks, live end-to-end flows, and several AI extensions remain unverified or deferred.

## Quick Verification Commands

```bash
# JavaScript / TypeScript workspace checks
npm ci
npm run prisma:generate --workspace @fincore/backend # does not connect to a database
npm exec --workspace @fincore/frontend -- next typegen
npm run format:check
npm run lint
npm run typecheck --workspaces --if-present
node --test "apps/frontend/tests/*.test.mjs"
npm --workspace @fincore/backend test -- unit.test auth-rate-limit env-config test-database-guard

# Python service environment validation
cd apps/analytics-service && uv sync --frozen --dev && uv run python -m compileall app tests && uv run pytest tests/test_calculations.py -q

# Infrastructure configuration validation
docker compose --env-file .env.example config --quiet
docker compose -p fincore-local config --quiet
# After reviewing the isolated project and local .env, start the local stack:
docker compose -p fincore-local up --build
```

On Windows, if the existing Python 3.13.1 environment hangs in `asyncio`, keep it intact and use a separate locked Python 3.13.11 environment:

```powershell
uv python install 3.13.11
$env:UV_PROJECT_ENVIRONMENT = Join-Path $env:TEMP 'fincore-analytics-python31311'
uv sync --locked --all-groups --project apps/analytics-service --python 3.13.11
uv run --locked --project apps/analytics-service --python 3.13.11 pytest -q
Remove-Item Env:UV_PROJECT_ENVIRONMENT
```

## Documentation Index

- [System Architecture](docs/architecture/system-architecture.md)
- [Service Ownership & Boundaries](docs/architecture/service-ownership.md)
- [Initial Database Architecture Principles](docs/architecture/database-principles.md)
- [Security Architecture & Trust Boundaries](docs/security/security-architecture.md)
- [Risks, Technical Decisions & ADRs](docs/architecture/risks-and-adrs.md)
- [Assessment Traceability Matrix (Assessments 01–15)](docs/assessments/traceability-matrix.md)
- [Environment & Dependency Verification](docs/environment/dependency-verification.md)
- [API contract (OpenAPI)](docs/contracts/openapi.yaml) and [Postman collection](docs/postman/README.md)
- [Incidents & recovery drills](docs/incidents/README.md)
- [Submission Evidence](docs/submission-evidence/README.md)

## Concurrency and load test

```bash
npm run build --workspace @fincore/backend
DATABASE_URL='postgresql://…@127.0.0.1:5432/fincore_test?connection_limit=20' node apps/backend/scripts/transfer-load-test.mjs
```

The script first races two 60.00 transfers against a balance of 100.00, 50 times, and stops if any round lets both through, goes negative or adds an extra ledger entry. Then it measures load. It truncates every table and therefore refuses any database except a loopback `fincore_test`.

| Scenario (2,000 transfers, 16 at a time) | Transfers/s |      P50 |      P95 |      P99 | Errors | Most sessions waiting on locks |
| ---------------------------------------- | ----------: | -------: | -------: | -------: | -----: | -----------------------------: |
| Independent accounts                     |          87 | 177.9 ms |   234 ms |   271 ms |     0% |                              0 |
| Every transfer debits the same account   |          48 | 337.3 ms | 376.4 ms | 408.2 ms |     0% |                             15 |

Measured on 2026-12-30 with client, API and PostgreSQL 16 sharing two 2.1 GHz cores and 8 GB of memory, and with Prisma's JavaScript engine because the native one could not be downloaded there. Treat it as a baseline to repeat on your own machine, not as capacity. Raw output: [docs/evidence/transfer-load-test-2026-12-30.json](docs/evidence/transfer-load-test-2026-12-30.json).

## Security

JWT access and refresh tokens, role and ownership checks on every account, HMAC-signed webhooks with replay limits, request-hash-bound idempotency keys, append-only audit events. Details: [docs/security](docs/security/security-architecture.md).

## What is simulated

| Area                                     | Status           | What it really does                                                                            |
| ---------------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------- |
| Ledger, transfers, holds, reconciliation | Real             | PostgreSQL transactions, row locks and triggers                                                |
| Payment provider                         | **Simulated**    | In-process sandbox. The signed webhook flow is real; no bank or card network is involved.      |
| Notifications                            | **Simulated**    | The outbox, worker, retries and dead-letter handling are real. The delivery adapter is a mock. |
| Risk scoring                             | Real, rule-based | No machine-learning model                                                                      |
| Assistant                                | Real, optional   | Uses the configured LLM. Without a key it does not call one.                                   |
| Redis                                    | Not implemented  | Runs in Compose but no code uses it                                                            |
| Money, customers                         | **Simulated**    | All data is synthetic                                                                          |

## Limitations

- Not for real funds: there is no KYC, fraud programme or regulatory review.
- Transfers from one account are serialised by design, so a single hot account is slower than many accounts. See the figures below.
- Login rate limits are kept in process memory, so they multiply with the number of instances.
