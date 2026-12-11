# FinCore Postman collection

Synthetic data only; payments use the mock sandbox provider.

1. Import `FinCore.postman_collection.json` and `FinCore.local.postman_environment.json`.
2. Select the **FinCore local** environment and fill in the blank values in Postman. **Never save real values into the environment file in this repository.**
   - `customerA…` / `customerB…`: two customer logins that each have an active USD wallet. The demo customers work only if the backend is connected to `fincore_demo`; the Compose backend uses the database named in `.env`.
   - The demo emails are already filled in; the passwords are in the demo credential file kept outside this repository.
   - `webhookSecret`: the backend's `PAYMENT_WEBHOOK_SECRET` (folder 5 only).
   - `staffEmail` / `staffPassword`: an `ADMIN` or `RISK_ANALYST` login (folder 6 only). `demo:provision` does not create one; see below. If an older import left a `staffToken` in your environment, delete it: it would hide the token saved by the staff login.
3. Run the folders in order. Folder 1 needs no login.

**If a login returns 400,** a value is blank, misspelled, or has a stray space, quote, or line break: the response's `details` names the field. A wrong password returns 401. After five login requests in 15 minutes, successful or not, logins return 429.

Folder 4 moves 1.00 synthetic USD and folder 5 deposits 5.00, so balances change. This alters the recorded demo balances that `verify-demo.mjs` expects, so do not run folders 4–5 against `fincore_demo` before a demo verification.

## Staff login for folder 6

`apps/backend/src/scripts/provision-demo-staff.ts` adds one synthetic `RISK_ANALYST` login to `fincore_demo`. It refuses any other database, reads the password from piped input without printing it, and never changes an existing login, so a lost password cannot be reset with it. An operator must run it deliberately.

Each **Run reconciliation** saves a permanent run, its findings, and an audit record. The other three reports only read.

**Logging out (folder 7):** re-importing the collection clears its saved tokens. If one is missing, the folder logs in again using the environment's customer values, which counts towards the login limit. It also checks that logging out A revokes A's refresh token and leaves B's working. Trying a revoked token is recorded as a reuse attempt in the audit log.

**What has been checked:** folder 1 was run with Newman against the real Express app without a database. Folders 2–7 need a running database and have not been run yet.
