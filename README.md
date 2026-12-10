# FinCore — Digital Wallet, Ledger & Payment Processing Platform

FinCore is a simulated digital finance platform built as an independent monorepo satisfying the 15 mandatory assessments and their AI & Agentic Engineering extensions defined in the **FinCore Project 02 Assessment Handbook**.

> **Safety & Simulation Notice:** FinCore operates exclusively on synthetic financial data and sandbox integrations. It never processes real funds or stores real banking credentials.

## Local Stack

Docker Compose can build and run the frontend, backend, analytics service, PostgreSQL, and Redis. Copy `.env.example` to `.env`, replace every `replace_with_...` value with a unique local value, and keep the PostgreSQL password consistent in `POSTGRES_PASSWORD` and `DATABASE_URL`. Generate secrets with `openssl rand -hex 32`; never reuse them across environments or commit `.env`. Run this stack with the isolated Compose project name shown below. `docker-compose.yml` also sets that name as the default. Its project-scoped volumes are separate from the `fincore` project and from other local databases. The frontend API origin is compiled into the browser bundle; set `NEXT_PUBLIC_FINCORE_API_URL` before building if it is not `http://localhost:4000`.

Compose does not apply Prisma migrations. Use only the isolated `fincore-local` development database and verify its container and volume before applying migrations. Published development ports bind to loopback.

## Repository Layout

```text
FinCore/
├── .github/workflows/          # GitHub Actions CI baseline
├── apps/
│   ├── frontend/               # Next.js App Router, React, TypeScript, Tailwind CSS, TanStack Query
│   ├── backend/                # Node.js, Express, TypeScript, Prisma ORM (Primary Business API)
│   └── analytics-service/      # Python 3, FastAPI, Pydantic, pytest (Risk, Calculations, AI/Retrieval)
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
node --test apps/frontend/tests/assessment01-api.test.mjs
npm --workspace @fincore/backend test -- tests/auth-rate-limit.test.ts tests/env-config.test.ts tests/notification-ops.unit.test.ts tests/reconciliation-failure.unit.test.ts tests/test-database-guard.test.ts tests/webhook-errors.unit.test.ts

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
- [Submission Evidence](docs/submission-evidence/README.md)
