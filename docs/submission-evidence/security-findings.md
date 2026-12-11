# Security findings

## npm audit

Fresh audit on 11 December 2026, after upgrading Zod (see below): `npm audit` reports **7 affected package findings** (4 high, 1 moderate, 2 critical). The production-only audit used by CI reports **4 findings, all high**, down from 5. These count affected packages, not unique CVEs.

### Fixed: Zod 3.25.76 → 4.6.7 (high)

Zod validates every API request body, so its memory-exhaustion advisory was reachable from untrusted input. Both the backend and frontend now use Zod 4.6.7. The migration:

- replaced deprecated calls (`z.string().uuid()` → `z.uuid()`, `z.string().email()` → `z.email()`, `z.nativeEnum` → `z.enum`, `.merge` → `.extend`, the refinement `message` option → `error`);
- changed one default to the parsed type (`NOTIFICATION_WORKER_ENABLED` defaults to `true`, as before);
- updated the frontend form resolver's types.

Behavior changes to be aware of:

- **Validation messages:** the wording of Zod's built-in messages changed. Error codes and fields are unchanged, and custom messages such as the password rules are kept.
- **Stricter ID check:** `z.uuid()` accepts only RFC 9562 UUIDs. Database-generated IDs and every fixed ID in the tests already comply.

Type checks, lint, formatting, the backend and frontend builds, 161 database-free backend tests, 11 frontend tests and the browser checks pass. **The database integration suite must pass with Zod 4 before this change is committed.**

### Not fixed: Prisma 6.19.3 chain (4 high)

- **Path:** `@prisma/client` → (peer) `prisma` → `@prisma/config` 6.19.3, which pins `deepmerge-ts` 7.1.5 (stack exhaustion on recursive objects) and `effect` 3.21.0 (ReDoS in `Schema.TemplateLiteral`).
- **Fix:** Prisma 7.10.1 or later. That is a major upgrade: it requires a PostgreSQL driver adapter (`@prisma/adapter-pg`), a `prisma.config.ts` file, a new client generator, explicit environment loading, and different connection-pool and SSL defaults.
- **Why not now:** FinCore's ledger relies on raw SQL, row locks and transaction behavior. Changing the database driver needs its own review and a full integration and recovery-drill run. A version override was considered but not applied, because it would run Prisma with versions it was not released with.
- **Remaining risk: low.** `@prisma/config` runs only in Prisma CLI commands (`generate`, `migrate`) on configuration that developers control. It is not reachable from API requests. The CLI is also installed in the backend image, as a peer dependency of `@prisma/client`, but the image does not run it on start-up.

### Not fixed: Vitest (2 critical, 1 moderate, development only)

`vitest`, `tinypool` and `@vitest/mocker` affect only the test runner and are not in any production image. The fix is a major Vitest upgrade.

The CI dependency-audit job therefore still fails, by design, until the Prisma upgrade is done. It has not been weakened.

Advisory references reviewed:

- [PostCSS source-map issue](https://github.com/advisories/GHSA-fxqj-rqcc-2cmp)
- [PostCSS file disclosure](https://github.com/advisories/GHSA-6g55-p6wh-862q)
- [Zod issue](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)
- [deepmerge-ts issue](https://github.com/advisories/GHSA-ggr8-5vv4-36mx)
- [Effect issue](https://github.com/advisories/GHSA-7589-6fvf-x4pw)
- [Tinypool issue](https://github.com/advisories/GHSA-5gmw-xhrv-c9v3)

## Operational limitations

- The dead-letter inspection route is restricted to authenticated ADMIN, SUPPORT, and RISK_ANALYST roles and returns bounded pages without raw error text or notification payload. Existing authorization is global staff access; customer/tenant-specific scoping is not modeled by the current authorization schema and remains a policy limitation if tenant-bound staff access is required.
- The Windows Python 3.13.1 virtual environment still has an `asyncio.run` hang; all 15 analytics tests pass in a separate Python 3.13.11 environment and in the Python 3.13.11 container. The old environment was preserved.
- Database-backed flows were tested against the new isolated `fincore_test` database. The existing FinCore development container and its volume were not connected to or modified.
