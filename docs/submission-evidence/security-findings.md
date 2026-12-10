# Security findings

## npm audit

After the PostCSS lockfile fix described below, `npm audit --json` returns exit code 1 and reports **8 affected package findings** (5 high, 1 moderate, 2 critical), down from 10. The production-only result is **5 findings** (all high), down from 7. These are affected package findings, not a count of unique CVEs.

Direct findings:

- `next` (moderate): **resolved** without upgrading Next.js 15.5.29. It was reported only because of its nested PostCSS copy.
- `prisma` (high): direct backend development dependency; the advisory spans current Prisma 6.x and the remediation needs Prisma compatibility review.
- `zod` (high): direct runtime dependency at 3.25.76; the fixed release is Zod 4.6.7 (major schema migration; no patched Zod 3 release is listed).
- `vitest` (critical): direct backend test dependency; npm offers Vitest 5.1.2 (major).

Transitive findings:

- `@prisma/config` (high), `deepmerge-ts` (high), and `effect` (high) beneath Prisma.
- `postcss` (high): **resolved in the lockfile**. The override in the root `package.json` was not taking effect because `package-lock.json` still held a stale nested 8.4.31 entry. That entry was removed, so Next.js now resolves to the existing PostCSS 8.5.34. A clean `npm ci` and Next.js production build passed in a separate copy. Existing `node_modules` folders keep 8.4.31 until dependencies are next installed.
- `@vitest/mocker` (moderate) and `tinypool` (critical) under Vitest; npm's suggested Vitest update is major.

A potential narrow remediation candidate for a later approved change is Effect to 3.22.1 (same major). It is not applied. Prisma/deepmerge ranges need compatibility review; Zod and Vitest need major upgrades. All other dependency changes were deferred by direction, and `npm audit fix` was not run.

The current CI job's production-only audit is expected to fail on the outstanding production findings. Full-tree critical findings are also unresolved. No claim of a clean dependency audit is made.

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
