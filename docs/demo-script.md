# Demonstration script

Record the running application, not slides. Target length: 5 minutes. Use only the synthetic demo data, and keep `.env` files, keys and other browser tabs off screen.

## Set up

```bash
npm run build --workspace @fincore/backend
export DATABASE_URL='postgresql://…@127.0.0.1:5432/fincore_test?connection_limit=20'
```

## Scenes

|   # | Show                                                                   | Say                                                                |
| --: | ---------------------------------------------------------------------- | ------------------------------------------------------------------ |
|   1 | Two accounts and a transfer in the web app                             | Every transfer is a balanced pair of ledger entries.               |
|   2 | Send the same request twice with one `Idempotency-Key`                 | The second call replays the first result.                          |
|   3 | Run `node apps/backend/scripts/transfer-load-test.mjs --rounds 50`     | Two transfers of 60 compete for 100. One wins every time.          |
|   4 | The `load` part of the output                                          | Read out throughput, P95 and the lock waits, and name the machine. |
|   5 | `UPDATE ledger_entries SET amount_minor = 1` in psql on a posted entry | The database refuses to edit posted entries.                       |
|   6 | A reconciliation run with a discrepancy                                | It reports problems and never edits the ledger.                    |

## Before you publish

- Every number you say must be on screen or in a committed report.
- Say which parts are simulated; the list is in the README.
- Upload to YouTube, then put the link in the README next to "Demonstration video".
