# Payments, Webhooks & Notification Outbox (Milestone 4)

> **Status:** Stage A remediation and Stage B notification delivery implemented. The
> payment rail remains an explicitly labeled **MOCK_SANDBOX** integration plus
> PostgreSQL-backed webhook and outbox tables. A durable, PostgreSQL-backed
> notification worker now claims and delivers outbox rows through a clearly labeled
> **MOCK** adapter. No real money, live payment provider, or real notification
> transport is used.
>
> Redis-backed job queues are intentionally not used: the PostgreSQL outbox plus
> leasing is already durable. The MCP tool server is **still not implemented** and
> must not be described as complete.

## Scope and components

| Component           | Location                                                                                                     | Purpose                                                                                     |
| ------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| Sandbox provider    | `apps/backend/src/payments/provider.interface.ts`                                                            | Deterministic `MOCK_SANDBOX` initiation, HMAC verification, provider-side idempotency cache |
| Payment service     | `apps/backend/src/services/payment.service.ts`                                                               | Two-phase initiation, webhook payload binding, settlement and account revalidation          |
| REST routes         | `apps/backend/src/routes/payments.routes.ts`                                                                 | Payment initiation, list and detail with explicit public projections                        |
| Webhook route       | `apps/backend/src/routes/webhooks.routes.ts`                                                                 | Unauthenticated-but-HMAC-protected provider callback                                        |
| Reconciliation      | `apps/backend/src/services/reconciliation.service.ts`                                                        | Read-only comparison of payments, webhooks and ledger postings                              |
| Notification outbox | `apps/backend/src/notifications/notification.service.ts`                                                     | Durable deduplicated enqueue plus a one-shot helper                                         |
| Delivery contract   | `apps/backend/src/notifications/notification.adapter.ts`                                                     | Provider-independent interface and an explicitly **MOCK** adapter                           |
| Notification worker | `apps/backend/src/notifications/notification.worker.ts`                                                      | PostgreSQL claim/lease, backoff, dead-lettering, crash recovery, graceful shutdown          |
| Database invariants | `apps/backend/prisma/migrations/20261209190000_harden_payment_webhook_notification_invariants/migration.sql` | Forward-only insert/update/delete constraints and triggers                                  |

The original M4 migration
`20261209174500_add_payments_webhooks_notifications` is already applied and must not
be edited. All subsequent database hardening is in the separate forward-only
migrations above. Stage B adds two further additive, forward-only migrations:

- `20261210010000_add_notification_worker_lease` — `locked_until` and
  `processing_started_at` lease columns, a claim index, and a lock-consistency check.
- `20261210020000_add_notification_dead_letter_marker` — `dead_lettered_at` plus a
  consistency check distinguishing a retry-scheduled failure from a terminal one.

## Configuration

`PAYMENT_WEBHOOK_SECRET` is required in every environment. The backend fails fast
during configuration loading when it is:

- missing,
- shorter than 32 characters,
- a known placeholder or example value (including the original hardcoded sandbox
  default), or
- low entropy.

The secret is never logged and is never included in validation messages or API
responses. Local sandbox configuration must be explicit:

```bash
# .env (local development only)
PAYMENT_WEBHOOK_SECRET=<openssl rand -hex 32>
PAYMENT_WEBHOOK_REPLAY_WINDOW_SECONDS=300
```

The snapshot stores only a SHA-256 hash of the raw signed request body. The raw
payload is retained in `webhook_events.payload` for audit/replay diagnostics but is
never returned by a customer API.

## Payment initiation: at-least-once, provider-idempotent

A PostgreSQL transaction cannot include an external provider call atomically, so
initiation is deliberately split into three phases:

1. **Durable claim (database transaction).** Claim the idempotency key and insert a
   `payments` row in `CREATED` status. The row's `reference_id` is generated once and
   persisted **before** the provider is called. Target and clearing accounts are
   locked and validated inside this transaction.
2. **Provider call (outside the transaction).** Call the sandbox provider with the
   persisted `referenceId` as the outbound idempotency key. Repeating the call with
   the same key returns the same provider result. Delivery is at-least-once, not
   exactly-once.
3. **Durable completion (database transaction).** Lock the idempotency key and
   payment row, apply the provider outcome (`PENDING` or `FAILED`), enqueue the
   notification outbox row, write the audit event, and store the replayable response.

Concurrent duplicates see the live idempotency claim and receive
`409 IDEMPOTENCY_IN_PROGRESS` without calling the provider. A crash or database
failure after the provider accepted but before phase 3 leaves a durable `CREATED`
payment row and a retryable idempotency key. Retrying with the same key resumes using
the same `referenceId`, so the provider-side idempotency key prevents duplicate
external payments.

> **Sandbox limitation:** `SandboxMockPaymentProvider` keeps its idempotency cache in
> memory. If the process (and therefore the provider instance) is recreated, that cache
> is lost. The sandbox still returns the same deterministic `SBX-<referenceId>` value
> because FinCore reuses the durable `referenceId`, which proves **local recovery
> determinism only**. It does not prove that a real external provider would deduplicate
> after losing its own state. With a real adapter, de-duplication is guaranteed only if
> the provider durably honours the outbound idempotency key across failures.

The provider does **not** post to the ledger during initiation. Ledger posting happens
only after a signed `payment.succeeded` webhook.

## Webhook integrity

`POST /api/v1/webhooks/:provider`

Required headers:

- `X-Webhook-Timestamp`: Unix seconds, within `PAYMENT_WEBHOOK_REPLAY_WINDOW_SECONDS`.
- `X-Webhook-Signature`: hex HMAC-SHA256 of `<timestamp>.<raw-body>`, optionally
  prefixed with `sha256=`.

Processing rules:

1. The HMAC is verified against the exact raw request bytes before body validation.
2. Events are deduplicated by `(provider_name, external_event_id)`.
3. On a duplicate event ID, the stored `payload_hash` is compared with the incoming
   raw-body hash.
   - Identical payload: idempotent replay; a previously `FAILED` event is retried
     safely.
   - Different payload: rejected with `409 WEBHOOK_PAYLOAD_MISMATCH`, audited, and
     the original stored snapshot is never overwritten.
4. Amount and currency must match the internal payment.
5. On success, the target and clearing accounts are re-locked and revalidated for
   `ACTIVE` status and matching currency before posting the balanced deposit journal.
6. Duplicate or concurrent successful deliveries cannot post a second journal.
   Terminal payments (`SUCCEEDED`, `FAILED`, `CANCELLED`) reject incompatible
   out-of-order transitions.
7. Business rejections return `4xx`. Unexpected infrastructure or database failures
   return `503 WEBHOOK_PROCESSING_UNAVAILABLE` so the provider redelivers the event.

## Database invariants

The new forward-only migration extends the existing payment lifecycle trigger and
adds checks/triggers so that direct SQL cannot bypass application rules:

- Payment `reference_id`, initiating user, accounts, amount, currency, provider name
  and idempotency key are immutable.
- `provider_reference` may be assigned once (NULL → value) and is immutable afterward.
- `SUCCEEDED` requires `succeeded_at` **and** a real `POSTED` `ledger_journals` row.
- Non-succeeded payments cannot claim a journal or `succeeded_at`.
- `FAILED` requires `failed_at`; `CANCELLED` requires `cancelled_at`.
- Payment currency must match both target and clearing-account currency, and the
  clearing account must be `SYSTEM_CLEARING` or `SYSTEM_TREASURY`.
- Webhook event identity and signed payload snapshot fields are immutable; processed
  events cannot be deleted.
- Notification outbox identity fields are immutable, attempts cannot exceed
  `max_attempts`, and `SENT` requires `sent_at`.
- Notification outbox rows carry an explicit lease (`locked_until` /
  `processing_started_at`) and a terminal `dead_lettered_at` marker. A `FAILED` row is
  either retry-scheduled (`next_retry_at` set, no marker) or terminal (no
  `next_retry_at`, marker set), so a dead-lettered row can never be re-claimed.

These triggers are independent of the M1–M3 ledger triggers and do not alter historical
journals or entries.

## Notification delivery worker (Stage B)

The outbox remains the durable source of truth. Delivery is performed by an in-process
worker that starts and stops with the backend server; there is **no Redis dependency**
because PostgreSQL already provides durable storage and safe concurrent claiming.

### Claim and lease protocol

1. A single `UPDATE ... FROM (SELECT ... FOR UPDATE SKIP LOCKED) ... RETURNING`
   statement claims up to `NOTIFICATION_WORKER_BATCH_SIZE` eligible rows. Eligibility:
   `status IN (PENDING, FAILED)`, `dead_lettered_at IS NULL`,
   `attempt_count < max_attempts`, `next_retry_at` reached (or null), and no live lease.
2. The same statement increments `attempt_count`, records `processing_started_at`, and
   sets `locked_until = now + NOTIFICATION_WORKER_LEASE_MS`. Concurrent workers skip
   locked rows instead of blocking or double-delivering.
3. The adapter call happens **outside** any database transaction and is bounded by
   `NOTIFICATION_WORKER_DELIVERY_TIMEOUT_MS`. A thrown error or timeout is treated as a
   retryable failure.
4. Completion uses an optimistic guard on the claimed `attempt_count`. If another worker
   has since re-claimed the row (stale lease), the completion is discarded and logged as
   a stale completion instead of overwriting newer state.

### Retry, backoff and dead-letter

- Retryable failures set `status = FAILED` and
  `next_retry_at = now + min(base * 2^(attempt-1), max)`, using
  `NOTIFICATION_WORKER_BACKOFF_BASE_MS` and `NOTIFICATION_WORKER_BACKOFF_MAX_MS`.
- Permanent adapter failures and attempt exhaustion set `status = FAILED`,
  `next_retry_at = NULL`, and `dead_lettered_at = now`. The schema has no `DEAD_LETTER`
  enum value, so this marker is the explicit terminal representation; it is auditable
  and excluded from all future claims.
- Delivery is **at-least-once**. A crash after the adapter accepts but before completion
  can cause a second delivery after the lease expires. Exactly-once would require the
  external provider to durably honour an idempotency key; the bundled MOCK adapter has
  no external side effects, so this is safe locally but must not be read as a guarantee
  for a real transport.

### Crash recovery and shutdown

- A worker that is force-killed leaves `locked_until` set. Once the lease expires the
  row becomes eligible again, so no manual intervention is required. `attempt_count` is
  preserved and still bounded by `max_attempts`.
- If the crash happens on the **final permitted attempt**, the normal claim query cannot
  take the row again (`attempt_count < max_attempts` is false). Before every batch the
  worker runs an atomic `FOR UPDATE SKIP LOCKED` sweep that transitions such expired
  leases to terminal `FAILED` with `dead_lettered_at`, clears the lease fields, and
  preserves `attempt_count`/`max_attempts`. Completion updates also require
  `dead_lettered_at IS NULL`, so a stale worker cannot resurrect a swept row.
- `stop()` clears the poll timer, waits for an in-flight batch to finish, and leaves no
  timer behind. The server wires this to `SIGINT`/`SIGTERM` before closing the HTTP
  server and disconnecting Prisma.

### Financial isolation

The worker only reads and updates `notification_outbox`. It never writes to
`ledger_journals`, `ledger_entries`, `payments`, `transfers`, or balances. Notification
success, failure, delays or dead-lettering therefore cannot settle, reverse, duplicate
or block a completed financial transaction. Outbox rows are enqueued inside the
financial transaction that caused them, so the _record_ is durable with the money
movement, while _delivery_ is fully decoupled and best-effort.

## API behavior

| Endpoint                                                     | Role                                            | Notes                                                                              |
| ------------------------------------------------------------ | ----------------------------------------------- | ---------------------------------------------------------------------------------- |
| `POST /api/v1/payments`                                      | `CUSTOMER`, `ADMIN`                             | Requires `Idempotency-Key`; returns `201` for pending/succeeded, `422` for decline |
| `GET /api/v1/payments`                                       | authenticated; customers scoped to own accounts | Explicit public field projection                                                   |
| `GET /api/v1/payments/:paymentId`                            | authenticated + ownership/RBAC                  | Explicit public field projection                                                   |
| `POST /api/v1/webhooks/:provider`                            | provider HMAC                                   | No user bearer token                                                               |
| `GET /api/v1/admin/reconciliation`                           | `ADMIN`, `RISK_ANALYST`                         | Legacy read-only live report (full arrays)                                         |
| `POST /api/v1/admin/reconciliation/run`                      | `ADMIN`, `RISK_ANALYST`                         | Persist immutable run/report; optional `Idempotency-Key`                           |
| `GET /api/v1/admin/reconciliation/runs`                      | `ADMIN`, `RISK_ANALYST`                         | Paginated run history                                                              |
| `GET /api/v1/admin/reconciliation/runs/:runId`               | `ADMIN`, `RISK_ANALYST`                         | Persisted run and immutable report snapshot                                        |
| `GET /api/v1/admin/reconciliation/runs/:runId/discrepancies` | `ADMIN`, `RISK_ANALYST`                         | Paginated discrepancies with type/severity/payment/reference filters               |

Customer responses intentionally exclude `idempotency_key_id`, `initiated_by_user_id`,
`clearing_account_id`, and ORM bookkeeping fields.

## Implemented, mocked and still outstanding

### Implemented (Stage B)

- Durable PostgreSQL outbox with deduplicated enqueue inside the caller's transaction.
- Concurrency-safe claiming (`FOR UPDATE SKIP LOCKED`), lease-based crash recovery
  (including crashes on the final permitted attempt via the atomic recovery sweep),
  bounded exponential backoff, configurable attempt limits, and terminal dead-lettering.
- An executable `src/main.ts` entry point with `build`, `dev` and `start` scripts. The
  worker starts only after the HTTP server listens, and importing the entry module has no
  side effects.
- Graceful worker startup/shutdown wired to the server lifecycle.
- Real-PostgreSQL integration coverage for the full delivery matrix.

### Implemented (Stage C1)

- Durable `reconciliation_runs` and `reconciliation_discrepancies` tables with
  terminal-run, count, truncation, fingerprint and details check constraints.
- One PostgreSQL `REPEATABLE READ`, read-only transaction per run (`asOf` is the
  transaction snapshot timestamp) with `statement_timeout` protection.
- Bounded ascending keyset scans of payments, webhook events and ledger journals in
  batches of 500 by default; discrepancy persistence is also batched.
- Twelve issue types classified as `INFO`/`WARNING`/`CRITICAL`, with deterministic
  SHA-256 fingerprints and a configurable maximum retained discrepancy count. Retained
  findings are deduplicated exactly; post-cap findings use a fixed-size FIFO cache so
  collector memory stays bounded regardless of source volume.
- `RUNNING -> COMPLETED` or `RUNNING -> FAILED` lifecycle; completed runs and
  discrepancies are protected by database immutability triggers. A `BEFORE INSERT`
  guard locks the run row and rejects appending discrepancies unless it is still
  `RUNNING`, so a completed or failed snapshot cannot gain findings.
- Final discrepancy persistence, run completion and the
  `RECONCILIATION_RUN_COMPLETED` audit event commit in one transaction using the
  stable run UUID as `resourceId`.
- Safe optional `Idempotency-Key` replay: terminal duplicates return the persisted
  run, in-progress duplicates return `409`, and no report cache is stored. Stale
  `RUNNING` recovery (30-minute default) runs before the idempotency lookup, so a
  retry reusing the key of an abandoned run observes the recovered `FAILED` run.
- A failed run is never presented as a clean report: replaying its key or listing its
  discrepancies returns `409 RECONCILIATION_RUN_FAILED`, and run detail returns
  `report: null` unless the run is `COMPLETED`.
- `droppedDiscrepancyCount` counts distinct post-cap findings accepted by the bounded
  FIFO deduplication cache. It is deterministic and bounded-memory; a duplicate of an
  older dropped finding that has left the cache may be counted again, so it is not an
  exact count of every unique omitted fingerprint.
- Paginated run history, run detail and filtered discrepancy endpoints (max
  `limit=100`).

### Explicitly mock / non-production

- `MockNotificationAdapter` is the only adapter. It sends no real email/SMS, performs no
  network I/O, uses no credentials, and logs only non-sensitive routing metadata.
- The payment rail remains `MOCK_SANDBOX`; no live provider is integrated.
- Redis is not used for jobs. The outbox plus PostgreSQL leasing already provides
  durable, safely claimed work, so adding Redis would not improve reliability here.

### Remaining limitations

- No production notification provider adapter (for example SES/Twilio). A real adapter
  must implement durable idempotency if exactly-once semantics are required; otherwise
  delivery remains at-least-once.
- No public dead-letter inspection/replay API. Terminal rows are queryable directly in
  `notification_outbox` (`dead_lettered_at IS NOT NULL`), but there is no operator UI or
  replay endpoint.
- No scheduled reconciliation trigger, Redis job queue, dead-letter replay API,
  settlement-file ingestion, financial repair or discrepancy resolution workflow yet.
  These remain C2–C5 scope.
- Reconciliation never mutates financial state: it only reads payments, webhooks and
  journals and writes run/discrepancy/audit rows.
- There is no payment cancel/refund/status-sync public API and the M1 settlement table is
  not used by the payment flow.
- Out-of-order terminal-state conflicts are surfaced as webhook processing failures;
  there is no automatic compensating ledger workflow.
- The MCP/read-only tool server required by the Assessment 08 AI extension is not
  implemented.
- `PaymentStatus.CREATED`/`PROCESSING` and `WebhookProcessingStatus.IGNORED` remain
  reserved states without a full public workflow.

## Verification

Stage A adds PostgreSQL integration coverage in
`apps/backend/tests/payments.integration.test.ts` for:

- missing/weak webhook secret configuration,
- duplicate outbound initiation,
- provider acceptance followed by persistence failure and safe recovery,
- identical and mutated webhook retries,
- concurrent duplicate webhook delivery,
- invalid signature and expired timestamp,
- balanced settlement and POSTED journal linkage,
- currency mismatch and frozen/closed account rejection,
- explicit public response fields,
- database-level payment and webhook snapshot invariants.

Stage B adds real-PostgreSQL integration coverage in
`apps/backend/tests/notifications.integration.test.ts` for:

- successful delivery marked `SENT` exactly once,
- transient failure followed by exponential-backoff retry and success,
- permanent failure dead-lettered without further retries,
- attempt-exhaustion dead-lettering and no re-claim afterward,
- final-attempt crash recovery for `max_attempts = 1` and `max_attempts > 1`,
- no re-claim or stale resurrection after final-attempt dead-lettering,
- two concurrent workers claiming disjoint rows,
- recovery of a crashed worker's abandoned lease,
- duplicate enqueue producing a single outbox row and a single delivery,
- tenant/recipient isolation across multiple customers,
- notification failure leaving payments, journals, entries and balances untouched,
- graceful shutdown after an in-flight delivery,
- the MOCK adapter being labelled non-production (`delivery_mode = MOCK`).

Stage C1 adds real-PostgreSQL integration coverage in
`apps/backend/tests/reconciliation.integration.test.ts` for:

- authorization on every reconciliation endpoint,
- a clean fully settled payment producing zero discrepancies,
- orphan events, duplicate provider references, failed payments/events and stale webhooks,
- amount/currency and webhook-payment link mismatches,
- unexpected journal type, missing wallet credit and missing clearing debit,
- pure balanced/unbalanced journal classification,
- persisted run history, detail and discrepancy retrieval with filters/pagination,
- stable-run-id audit evidence and sanitized FAILED-run evidence,
- database immutability of completed runs and discrepancies,
- rejection of discrepancy inserts into completed or failed runs, including a
  concurrent completion/insert race,
- bounded discrepancy deduplication before and after the retained cap,
- stale `RUNNING` recovery before idempotency replay and active-run `409`,
- truncation metadata at the configured cap,
- repeatable-read snapshot isolation from a row committed mid-run,
- idempotent replay without duplicate runs, and
- zero mutation of payments, webhooks, journals, entries or balances.

`apps/backend/tests/startup.integration.test.ts` additionally verifies that importing the
executable entry module does not start the HTTP server, the notification worker, or the
`SIGINT`/`SIGTERM` shutdown handlers during tests. Actual startup was verified by building
and running `dist/main.js`, which logged `notification_worker_started` and
`backend_server_started`.
