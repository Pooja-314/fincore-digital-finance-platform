# Validation results

Updated 10 December 2026 after preparing and starting the isolated local stack. Local secrets are held only in the ignored root `.env`; their values are not recorded here.

## Passed

| Check                                                       | Result                                                                                                                                                                                                                           |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run typecheck --workspaces --if-present`               | Passed for frontend and backend.                                                                                                                                                                                                 |
| `npm run lint`                                              | Passed.                                                                                                                                                                                                                          |
| `npm run format:check`                                      | Passed after formatting the transfer service, matrix, evidence report, and README.                                                                                                                                               |
| `node --test apps/frontend/tests/assessment01-api.test.mjs` | Passed: 5 tests in the previous validation pass.                                                                                                                                                                                 |
| `npm test --workspace @fincore/backend`                     | Passed: 136 tests across 11 files against the isolated database. The test run used a 20-connection/30-second local test pool and ran while the application backend/notification worker was stopped.                              |
| Concurrent ledger and transfer retest                       | Passed: 32 ledger tests and 12 transfer/reversal tests under default Prisma connection-pool settings after the transaction wait change.                                                                                          |
| Analytics `pytest -q`                                       | Passed: 15 tests on Windows Python 3.13.11 and separately in the Linux Python 3.13.11 container. One Starlette deprecation warning remains.                                                                                      |
| Analytics HTTP smoke                                        | `/health` 200, `/ready` 200, unauthenticated sample request 401, authenticated synthetic sample request 200 with 4 rows.                                                                                                         |
| `docker compose -p fincore-local config --quiet`            | Passed with the generated local `.env`.                                                                                                                                                                                          |
| Docker image builds                                         | Backend, frontend, and analytics images built sequentially. Backend TypeScript build and Prisma generation passed. npm reported 7 production findings at build time (now 5).                                                     |
| Local service health                                        | PostgreSQL, Redis, backend, analytics, and frontend report healthy under the isolated `fincore-local` Compose project. Frontend `/` 200; backend `/health` and `/ready` 200; analytics `/health` and `/ready` 200.               |
| Isolated database setup                                     | `fincore_test` is in container `fincore-local-postgres-1`, on port 55432, mounted on `fincore-local_fincore_postgres_data`. All 12 Prisma migrations applied after the container, database, and volume identities were verified. |
| Existing database protection                                | Existing `fincore-postgres` remained on `fincore_fincore_postgres_data`; it was inspected but never connected to. No existing database was modified.                                                                             |
| Local environment                                           | A new root `.env` was generated with unique random local secrets; Git ignore verification matched `.gitignore: .env`. Secret values were not printed or committed.                                                               |

## Synthetic demo verification

The isolated `fincore_demo` database holds two synthetic customers, two USD wallets, and a system treasury account. On 10 December 2026 the API-level demo verifier passed, covering customer login, wallet and history access, and a `403` for another customer's account.

- One transfer of USD 12.50 from Customer A to Customer B is posted. Resubmitting it with its original idempotency key left every financial record unchanged.
- Balances are USD 237.50 (Customer A) and USD 52.50 (Customer B). All three journals balance.

## Pre-commit corrections

Checked on 10 December 2026 in a separate copy of the working tree with the locked dependencies and no database: formatting, lint, and type checks pass, as do 45 database-free backend tests. The seven integration test files that delete data refused to start without a `fincore_test` URL.

## Runtime note

The existing analytics `.venv` uses Python 3.13.1 on Windows, where a minimal `asyncio.run(asyncio.sleep(0))` reproduction hangs. Python 3.11/3.10 on the workstation complete the same call. Installing a separate managed Python 3.13.11 and syncing the locked dependencies into a temporary environment resolved the hang: all 15 analytics tests passed. The old `.venv` was not replaced. The analytics Docker image also runs on Python 3.13.11 and passes the same tests and HTTP smoke checks.

## Remaining unverified

- Frontend login, dashboard, and transfer customer flow were not exercised in a browser. The same flow was verified at API level against the synthetic demo customers (see below).
- Database integration suites were not rerun after the test-database guards and the webhook and reconciliation error-handling changes.
- Browser E2E, public hosting, production deployment, GitHub Actions CI, backup/restore drill, and external payment/email/SMS provider behavior remain unverified.
- `npm audit` still exits 1 with 8 remaining package findings (5 high, 1 moderate, 2 critical). Five are production findings, all high: Zod, Prisma, and Prisma's dependencies. The other three are Vitest and its dependencies. The earlier PostCSS and Next.js findings are resolved by a lockfile correction with no version upgrades; remediation of the rest is deferred. See [security findings](security-findings.md).

The local stack is for synthetic development only. It is not a production deployment, and the local secrets must not be reused outside this environment.
