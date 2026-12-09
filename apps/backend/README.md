# `@fincore/backend`

Primary business API and sole authoritative writer to the PostgreSQL financial system of record.

- **Technology Baseline:** Node.js, Express.js, TypeScript, Prisma ORM, PostgreSQL, Redis.
- **Boundary Rule:** Owns authentication/authorization, wallet/account operations, double-entry ledger transactions, transfer consistency, sandbox payment orchestration, and AI request authorization.
- **Milestone 0 Scope:** Package boundary, strict TypeScript configuration, and Prisma datasource declaration only. No tables, migrations, or business endpoints are created in Milestone 0.
