# `@fincore/backend`

Primary business API and sole authoritative writer to the PostgreSQL financial system of record.

- **Technology Baseline:** Node.js, Express.js, TypeScript, Prisma ORM, PostgreSQL, Redis.
- **Boundary Rule:** Owns authentication/authorization, wallet/account operations, double-entry ledger transactions, transfer consistency, sandbox payment orchestration, and AI request authorization.
- **Milestone 0 Scope:** Package boundary, strict TypeScript configuration, and Prisma datasource declaration only. No tables, migrations, or business endpoints are created in Milestone 0.
- **Milestone 4 Stage A:** Sandbox payment initiation/webhooks are implemented with a required 32+ character `PAYMENT_WEBHOOK_SECRET`, provider-side idempotency keys, HMAC/replay/payload-hash binding, database invariants, and settlement-time account revalidation. Notifications are durable in an outbox but are **not dispatched by a worker** in Stage A. See `docs/architecture/payments-and-notifications.md`.
- **Milestone 4 Stage B:** A durable, PostgreSQL-backed notification delivery worker claims outbox rows with `FOR UPDATE SKIP LOCKED` leases, applies bounded exponential backoff and attempt limits, marks terminal failures with `dead_lettered_at`, recovers crashed leases (including crashes on the final permitted attempt), and shuts down gracefully. It runs through the executable `src/main.ts` entry point. The bundled adapter is explicitly **MOCK** (no real email/SMS, no Redis, no ledger coupling). See `docs/architecture/payments-and-notifications.md`.
- **Milestone 4 Stage C1:** Reconciliation runs are durable and immutable. A run uses one read-only `REPEATABLE READ` PostgreSQL snapshot with `asOf`, bounded 500-row keyset scans, execution limits and discrepancy truncation tracking. Completed runs, discrepancies and their audit event commit atomically under the stable run UUID. A database insert guard only permits appending findings while the run is `RUNNING`, retained findings are deduplicated with bounded collector memory, and stale-run recovery runs before idempotency replay. History/detail/discrepancy endpoints are paginated (max `limit=100`) and `POST /run` supports optional `Idempotency-Key` replay. Reconciliation never mutates financial state. Scheduled runs, replay/remediation, settlement-file ingestion and MCP remain future stages. See `docs/architecture/payments-and-notifications.md`.

## Building and running

From the repository root:

```bash
npm run build --workspace @fincore/backend
npm start --workspace @fincore/backend
```

From `apps/backend`:

```bash
# Production-style: compile once, then run the compiled entry point.
npm run build
npm start

# Development: compile and run in one step.
npm run dev
```

`npm start` executes `dist/main.js`, which invokes `startServer()` exactly once. The notification worker starts only after the HTTP server begins listening and is stopped on `SIGINT`/`SIGTERM`. Importing the entry module (as tests do) does not start the server or worker. For watch-mode development, run `npx tsc -p tsconfig.build.json --watch` in one terminal and `node --watch --enable-source-maps dist/main.js` in another.
