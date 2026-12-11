# Manual submission items

## Links and media

- Repository URL: <https://github.com/Pooja-314/fincore-digital-finance-platform>. It could not be opened without signing in on 10 December 2026, so confirm that evaluators have access.
- Local demo URL: `http://localhost:3000/` (the local Compose frontend is running). No public demo URL is available. Two synthetic demo customers exist in the isolated local `fincore_demo` database; their credentials are kept outside the repository.
- Recording location: none found in the repository.
- Screenshots: none found in the repository.

## Before external submission

1. Confirm that evaluators can open the repository.
2. Provide a hosted demo URL if one exists; otherwise mark the demo as local-only/not publicly deployed.
3. Capture screenshots or a short recording of login, balances, transaction history, transfer submission/status, and the synthetic-data banner. The synthetic demo customers and one verified transfer already exist in `fincore_demo`, but the running local backend must be pointed at that database first.
4. Run database integration suites only against an explicitly isolated test database, then record the exact database setup and test results.
5. Resolve the listed npm advisories through compatibility-tested dependency changes and rerun audit/build/tests.
6. Re-run analytics HTTP tests in a functioning async test runtime and build/smoke-test the analytics image.
7. Run CI and attach its result, then rerun the recovery drill on the final commit. The [local synthetic drill](../incidents/2026-12-10-recovery-drill-post-mortem.md) passed, but production recovery is unproven.
