# Manual submission items

## Links and media

- Repository URL: unavailable. `git remote -v` returned no configured remote.
- Local demo URL: `http://localhost:3000/` (the local Compose frontend is running). No public demo URL is available. Two synthetic demo customers exist in the isolated local `fincore_demo` database; their credentials are kept outside the repository.
- Recording location: none found in the repository.
- Screenshots: none found in the repository.

## Before external submission

1. Add the intended repository URL and confirm the remote points to the right project without pushing from this session.
2. Provide a hosted demo URL if one exists; otherwise mark the demo as local-only/not publicly deployed.
3. Capture screenshots or a short recording of login, balances, transaction history, transfer submission/status, and the synthetic-data banner. The synthetic demo customers and one verified transfer already exist in `fincore_demo`, but the running local backend must be pointed at that database first.
4. Run database integration suites only against an explicitly isolated test database, then record the exact database setup and test results.
5. Resolve the listed npm advisories through compatibility-tested dependency changes and rerun audit/build/tests.
6. Re-run analytics HTTP tests in a functioning async test runtime and build/smoke-test the analytics image.
7. Run CI and attach its result; execute a backup/restore drill before claiming recovery verification.
