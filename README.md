# FinCore — Digital Wallet, Ledger & Payment Processing Platform

FinCore is a simulated digital finance platform built as an independent monorepo satisfying the 15 mandatory assessments and their AI & Agentic Engineering extensions defined in the **FinCore Project 02 Assessment Handbook**.

> **Safety & Simulation Notice:** FinCore operates exclusively on synthetic financial data and sandbox integrations. It never processes real funds or stores real banking credentials.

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

## Milestone 0 Status

Milestone 0 establishes the repository foundation, service boundaries, strict quality tooling, local infrastructure baseline, and authoritative architecture and traceability documentation. Business features for Assessments 01–15 are intentionally deferred to their designated milestones.

## Quick Verification Commands

```bash
# JavaScript / TypeScript workspace checks
npm install
npm run format:check
npm run lint
npm run typecheck

# Python service environment validation
cd apps/analytics-service && uv sync --dev && uv run python -m compileall app tests

# Infrastructure configuration validation
docker-compose config
```

## Documentation Index

- [System Architecture](docs/architecture/system-architecture.md)
- [Service Ownership & Boundaries](docs/architecture/service-ownership.md)
- [Initial Database Architecture Principles](docs/architecture/database-principles.md)
- [Security Architecture & Trust Boundaries](docs/security/security-architecture.md)
- [Risks, Technical Decisions & ADRs](docs/architecture/risks-and-adrs.md)
- [Assessment Traceability Matrix (Assessments 01–15)](docs/assessments/traceability-matrix.md)
- [Environment & Dependency Verification](docs/environment/dependency-verification.md)
