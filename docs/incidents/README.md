# Incidents and recovery drills

## Recovery and duplicate-webhook drill

```bash
node scripts/drills/recovery-drill.mjs
```

Needs Docker and installed npm dependencies. The script starts its own PostgreSQL container with in-memory storage, a random name, and a random password, then removes it. It ignores `.env` and `DATABASE_URL`, so it cannot reach an existing database. All data is synthetic.

| Incident                | What happens                                                                                    | What must hold                                                                                   |
| ----------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Duplicate webhook storm | 50 simultaneous copies of one signed event, then renamed, altered, forged, and expired versions | One ledger journal, one credit, and altered or forged events refused                             |
| Total database loss     | Back up, make one more transfer, drop the database, restore                                     | Loss is detected, every table matches the backup, the ledger balances, and no old event re-posts |

The script writes every result to `evidence/`, including failures, and exits with an error if any check fails.

### Limits

- A logical backup loses everything after it was taken. The drill measures this; point-in-time recovery is not set up.
- Recovery times describe a tiny database on one machine and say nothing about production.
- The drill uses `pg_dump` and `pg_restore` with the same options as `scripts/backup-postgres.ps1` and `scripts/restore-postgres-to-new-db.ps1`, but does not run those scripts.
- Detection means the readiness endpoint and reconciliation. FinCore has no alerting.

## Status

Run once, on 10 December 2026, on a local computer with synthetic data: 26 checks passed, 0 failed. See the [post-mortem](2026-12-10-recovery-drill-post-mortem.md) and the [recorded evidence](evidence/recovery-drill-20261210T161448Z.json). This does not prove production disaster recovery.
