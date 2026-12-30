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

Type checks, lint, formatting, the backend and frontend builds, 161 database-free backend tests, 11 frontend tests and the browser checks pass. **Validation: 287/287 backend tests passed, including database integration tests against an isolated PostgreSQL database. Frontend tests and browser checks passed, and the backend and frontend production builds succeeded.**

### Fixed by a scoped override: Prisma 6.19.3 chain (4 high)

**Update, 30 December 2026.** The root `package.json` now overrides these two packages for `@prisma/config@6.19.3` only: `effect` 3.22.1 and `deepmerge-ts` 8.0.2. This replaces the decision below not to use overrides. Both advisories were reproduced on the old versions and no longer reproduce. Prisma's configuration results, generated client and calls to its migration engine are the same with both sets. `npm audit --omit=dev` reports 0 findings.

- **Residual risk:** Prisma 6.19.3 was not released with these versions. Prisma 7.10.1 does ship `deepmerge-ts` 8.0.2.
- **Upkeep:** the override applies to 6.19.3 only and stops working if Prisma changes. Remove it then, and run the audit again.

The rest of this section is the investigation of 11 December, kept for the record.

Investigated on 11 December 2026.

#### Dependency findings

```text
@fincore/backend
├── @prisma/client 6.19.3
└── prisma 6.19.3
    └── @prisma/config 6.19.3
        ├── deepmerge-ts 7.1.5
        └── effect 3.21.0
```

| Package        | Advisory                                                                 | Severity | Fixed in         |
| -------------- | ------------------------------------------------------------------------ | -------- | ---------------- |
| `deepmerge-ts` | [GHSA-ggr8-5vv4-36mx](https://github.com/advisories/GHSA-ggr8-5vv4-36mx) | High     | 8.0.0 and later  |
| `effect`       | [GHSA-7589-6fvf-x4pw](https://github.com/advisories/GHSA-7589-6fvf-x4pw) | High     | 3.22.1 and later |

npm reports four high findings: these two packages, plus `@prisma/config` and `prisma`, which are listed because they depend on them. The vulnerable packages come in through Prisma's configuration and CLI tooling. `@prisma/config` pins both versions exactly, so npm cannot select fixed versions on its own.

`prisma` is a development dependency of the backend, but npm counts it as production because `@prisma/client` declares it as a peer dependency. That is why it appears in the production-only audit.

#### Prisma versions investigated

Each version was installed in a separate scratch folder and audited with `npm audit --omit=dev`. FinCore's dependencies were not changed.

| Version            | `deepmerge-ts` | `effect`     | Result                                                                                                  |
| ------------------ | -------------- | ------------ | ------------------------------------------------------------------------------------------------------- |
| Prisma 6.19.3      | 7.1.5          | 3.21.0       | Vulnerable. It is the last 6.x release, so no 6.x patch exists                                          |
| Prisma 7.10.1      | 8.0.2          | 3.20.0       | **Still vulnerable.** It fixes `deepmerge-ts` but not `effect`; the audit still reports 3 high findings |
| Prisma 8.0.0-rc.42 | Not suitable   | Not suitable | Release candidate with a restructured package set; not adopted                                          |

Prisma 7.10.1, the latest stable release on the investigation date, does not resolve all production audit findings. Moving to it would also be a major migration: a required PostgreSQL driver adapter, a new `prisma.config.ts`, changed connection-pool settings, and changes around FinCore's transactions and raw SQL.

#### Exposure assessment

- **Where the code runs:** `@prisma/config` reads Prisma's configuration when the Prisma CLI runs, for example `prisma generate`, `prisma validate` and `prisma migrate deploy`. FinCore does not pass API request data to it, so ordinary API request handling does not reach these packages.
- **What remains:**
  - The packages are installed in development, CI, and the backend container image, which includes the CLI even though it does not run it on start-up.
  - A tampered configuration file or environment could reach them when the CLI runs.
  - They are part of the supply chain, so a further flaw or future change in them would reach FinCore through Prisma updates.
- **Assessment:** the exposure is reduced, not eliminated. These findings are not harmless, and this does not mean FinCore is fully protected.

#### Remediation decision

- Keep Prisma 6.19.3.
- Do not migrate to a new Prisma major version without separate compatibility testing, especially since 7.10.1 would not clear the audit.
- Do not use npm overrides or other forced dependency changes, which would run Prisma with versions it was not released with.
- Keep the GitHub Actions dependency-audit job enabled and unchanged.
- Accept that the job fails until Prisma publishes a fix. Its failure reflects these unresolved upstream findings.

#### When to reassess

Reassess Prisma when a stable release is published whose dependency tree includes **`deepmerge-ts` 8.0.0 or later** and **`effect` 3.22.1 or later**. Before adopting it:

1. Run a fresh `npm audit --omit=dev` on that release to confirm the findings are gone.
2. Treat any major-version change as a separate migration, with the full backend integration suite, the recovery drill, the Docker builds and a CI run.

### Not fixed: Vitest (2 critical, 1 moderate, development only)

`vitest`, `tinypool` and `@vitest/mocker` affect only the test runner and are not in any production image. The fix is a major Vitest upgrade.

On 11 December the CI dependency-audit job therefore still failed, by design, pending an upstream Prisma release that resolves both vulnerable dependency findings. A Prisma major-version upgrade alone is not sufficient unless its dependency tree is verified to contain fixed versions. The audit job has not been weakened.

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
