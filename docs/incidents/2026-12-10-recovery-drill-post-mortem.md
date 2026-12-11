# Post-mortem: duplicate webhooks and database loss drill

**Controlled local drill with synthetic data. Not a production incident, and not proof of production disaster recovery.**

- **When:** 10 December 2026, 16:14:48 to 16:16:29 UTC (101 seconds, including the backend build and migrations)
- **Result:** 26 checks passed, 0 failed
- **Where:** one Windows computer, Node.js 22.13.0, a disposable `postgres:16-alpine` container with in-memory storage
- **Evidence:** [recovery-drill-20261210T161448Z.json](evidence/recovery-drill-20261210T161448Z.json) (SHA-256 `70b9efba41163dd2526c056c88c6b1ef6f83cbe0f28eae5ad4454400155e8c33`)
- **Code:** commit `e6a6878` plus uncommitted changes, so the evidence does not identify the exact code. Run the drill again on the final commit.

Statements marked _Analysis_ come from reading the code. Everything else is recorded in the evidence file or fixed by the [drill script](../../scripts/drills/recovery-drill.mjs).

## Summary

Fifty simultaneous copies of one payment webhook produced one ledger journal and one credit. The database was then dropped. The API reported itself not ready and was ready again 8.886 seconds after the loss, without a restart. Every checked table matched the backup. One transfer made after the backup was lost, as expected, and was posted once when resent.

## Incident 1: duplicate webhook storm

| Event                                         | Result                                |
| --------------------------------------------- | ------------------------------------- |
| 50 simultaneous copies of one signed event    | All returned 200, in 1.734 s in total |
| Ledger effect of those 50                     | One journal; customer A credited $100 |
| 10 more events, new IDs, for the same payment | All accepted; still one journal       |
| Same event ID with a different amount         | Refused                               |
| Forged signature                              | Refused                               |
| Webhook dated one hour earlier                | Refused                               |
| The same transfer request sent twice          | Replayed; $25 moved once              |

No customer was credited twice, and no redelivery was needed.

### The `DUPLICATE_PROVIDER_REFERENCE` warning

**Expected in this drill.** Reconciliation raises it when more than one stored `payment.succeeded` event has the same provider reference. The drill causes this on purpose by sending ten events with new IDs for a payment that had already succeeded.

_Analysis:_ the 50 storm copies share one event ID and are stored as one row, so they do not cause the warning. The ten extra events are stored separately, making 11 for one payment and one warning. The evidence file records the warning but not the count of 11.

The ledger was still correct: one journal and no critical findings. _Analysis:_ the code always rates this finding as a warning. It appeared again after the restore because those rows were in the backup. In normal operation it should be investigated, since it means a provider is sending one payment under several event IDs.

With this warning present, reconciliation reported zero **critical** findings, not zero findings.

## Incident 2: total database loss

### Detection and readiness

After `DROP DATABASE`:

- `/ready` returned **503**.
- `/health` returned **200**, so the process stayed up.
- A webhook received **503**, which tells the provider to retry.

Time to detect was **not measured**: the script checked `/ready` immediately after causing the loss. FinCore has no alerting, so nobody would have been notified.

A separate check before the loss sent a correctly signed event with the wrong amount. It was refused, and reconciliation reported a critical `AMOUNT_MISMATCH`.

### Backup and restoration

| Measure        | Value                                                              |
| -------------- | ------------------------------------------------------------------ |
| Method         | `pg_dump` custom format, then `pg_restore --exit-on-error`         |
| Backup time    | 0.938 s                                                            |
| Backup size    | 130,761 bytes                                                      |
| Backup SHA-256 | `48dc906085cb891d8cdd44e54193024f845786ac070f4181fc0c8efe5b456223` |

### Ledger integrity

- Row counts and content hashes of all 14 checked tables matched the backup, as did the trigger and constraint names.
- A direct attempt to change ledger entries was still refused as immutable.
- No journal was unbalanced.
- Balances returned to their backup values: A $75.00, B $25.00.

### Recovery time

**8.886 seconds from loss to ready.** This covers the outage checks, recreating the database, restoring it, comparing tables, and waiting for `/ready`. It excludes human detection, the decision to restore, and finding a backup. The script started the restore immediately on a very small database, so this is not a production recovery time, and no recovery target has been set.

### The lost transfer

One $10 transfer was made after the backup and was lost, as any logical backup would lose it.

| Step                            | Result                                  |
| ------------------------------- | --------------------------------------- |
| Resent with its original key    | Posted as a new transfer                |
| Sent again with the same key    | Replayed, not posted again              |
| Old payment webhook redelivered | Accepted; no second credit              |
| Final balances                  | A $65.00, B $35.00                      |
| Final reconciliation            | 0 critical, 1 warning (explained above) |

The first resend was **not** recognised as a repeat, because its idempotency record was lost with the transfer. Recovery was safe because the original key was reused. _Analysis:_ sending it once under the original key and once under a new key would move the money twice.

## What this drill does not show

- **Loss of a server or disk.** The backup was stored inside the same container as the database, and only the database was dropped.
- **Durability.** Storage was in memory.
- **The operator scripts.** The drill did not run `backup-postgres.ps1` or `restore-postgres-to-new-db.ps1`.
- **Alerting or human response.** Neither was exercised.
- **Side effects during data loss.** The notification worker was not running.
- **Scale, hosting, or real providers.** The data was tiny, and the webhooks were generated locally.

## Findings and corrective actions

All are open. None is assigned or scheduled.

| Finding                                                                                     | Action                                                       | Priority |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | -------- |
| Nothing alerts when `/ready` fails                                                          | Add monitoring and measure time to detect                    | High     |
| Transfers after the last backup are lost                                                    | Set up point-in-time recovery                                | High     |
| The backup was stored with the database                                                     | Store encrypted copies elsewhere and drill from one          | High     |
| Nothing lists what was lost. Reconciliation was not run between the restore and the resend  | Keep an external transfer record and compare after a restore | High     |
| The wrong-amount event was recorded after the backup, so its record was lost in the restore | Copy audit and webhook records outside the database          | Medium   |
| The evidence does not identify the exact code                                               | Run the drill again on the final commit                      | Medium   |
