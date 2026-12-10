# Backup and restore operations

These scripts are operator-run PostgreSQL procedures. Review the active deployment's connection settings, retention policy, encryption-at-rest controls, access logs, and recovery objective before use. Keep backup files in an access-controlled directory outside the repository. The backup script prints a SHA-256 digest for integrity tracking; store that digest separately from the dump.

## Create a backup

1. Provision a secured backup directory and confirm adequate space.
2. Set `DATABASE_URL` in the current PowerShell process using the organization's secret manager. Do not place credentials on a command line or commit them. The script parses the URI and supplies libpq credentials through temporary `PG*` process environment variables, then restores their prior values.
3. Run `./scripts/backup-postgres.ps1 -BackupDirectory 'D:\secure\fincore-backups'` from an authorized operator session.
4. Record the printed digest and confirm the dump is covered by the configured retention and encryption policies.

The script invokes `pg_dump` in custom format without passing the connection URI in process arguments, and refuses to overwrite. It does not prune old backups.

## Restore for recovery or verification

The restore script is intentionally guarded and **must not be run as part of routine development or CI**. First verify the dump and digest, obtain incident/change approval, establish the correct server connection through the secret manager, and select a new isolated database name matching `fincore_restore_<suffix>`. Confirm capacity and access controls. Then provide only `FINCORE_RESTORE_DATABASE_URL` through the secret manager, pointing to the selected server and named new target database. Explicitly set `FINCORE_RESTORE_ALLOW=YES` for the operator process and invoke `./scripts/restore-postgres-to-new-db.ps1 -BackupFile '<verified dump>' -TargetDatabase 'fincore_restore_drill_20261210'`. The script parses one URI and uses its host, port, user, password, and SSL mode for both `createdb` and `pg_restore`, so both operations use the same endpoint; the URL itself is never passed as an argument. It checks that the URL database path matches the guarded target name, creates the database with `createdb` (which fails if it already exists), then restores without clean/drop options. Validate the new database before any application is pointed at it.

Never use production credentials for a drill. A failed restore can leave the new target partially populated; quarantine and inspect it before another attempt. Cleanup, if needed, requires a separate reviewed database administration procedure.

## File-only incident simulation

`scripts/simulate-auth-incident.ps1` writes a synthetic JSON event timeline to a new local file. It has no database or network behavior and refuses to overwrite an existing output. It does not simulate real authentication or prove production alerting.
