# FinCore — Transfers, Python Calculations & Risk Analytics (Milestone 3)

## 1. Transfer Consistency Engine (Assessment 07)

### Endpoints

- `POST /api/v1/transfers` (`CUSTOMER`, `ADMIN`) — Requires `Idempotency-Key` header (8–160 chars).
- `POST /api/v1/transfers/:transferId/reverse` (`ADMIN` only) — Reverses a `COMPLETED` transfer via compensating ledger entries.

### Transaction Boundaries & Atomicity

All transfer steps execute inside a **single PostgreSQL ACID transaction**:

1. **Transactional Idempotency Claim:** `INSERT INTO idempotency_keys ... ON CONFLICT (scope, key) DO NOTHING RETURNING id` scoped by `user:<userId>:POST:/api/v1/transfers` with canonical SHA-256 `request_hash`.
   - Concurrent duplicate requests with the same key block on PostgreSQL's unique index until the first transaction commits or rolls back.
   - If the first transaction commits, the duplicate reads `COMPLETED` and replays (`X-Idempotency-Replayed: true`) if `request_hash` matches, or returns `409 IDEMPOTENCY_CONFLICT` on payload mismatch.
   - If the first transaction rolls back (insufficient funds, validation error, DB failure), the `idempotency_keys` insert rolls back too—leaving zero phantom records and allowing safe retry.
   - **Ambiguous Commit Outcomes (e.g., network drop after server commit):** Client safely retries with the exact same `Idempotency-Key` and payload and receives the original committed transfer response (`X-Idempotency-Replayed: true`) with zero risk of double-debit.
2. **Deadlock-Free Row Locking:** Acquires `SELECT ... FROM financial_accounts WHERE id IN ($1, $2) ORDER BY id ASC FOR UPDATE` in deterministic UUID order, serializing concurrent debits against the same wallet without deadlocks.
3. **In-Transaction Available Balance Validation:** Computes `availableBalanceMinor = ledgerBalanceMinor - activeHoldsMinor` using the active transaction client (`tx`) inside the lock. Rejects overdrafts with `422 INSUFFICIENT_FUNDS`.
4. **Atomic Double-Entry Posting:** Calls `postLedgerJournalInTx(tx, ...)` (`DRAFT → DEBIT source + CREDIT destination → POSTED`, enforced at `COMMIT` by Milestone 1 deferred balance triggers), inserts `transfers` (`status = 'COMPLETED'`), inserts `audit_events`, and updates `idempotency_keys` (`status = 'COMPLETED'`, `response_status_code = 201`, `response_body`) atomically.

### Transfer State Machine (`trg_transfers_lifecycle`)

- `PENDING → COMPLETED | FAILED`
- `COMPLETED → REVERSED` (requires `reversal_journal_id` linked to a `POSTED` reversal journal)
- `FAILED` and `REVERSED` are terminal; core financial columns (`source_account_id`, `destination_account_id`, `amount_minor`, `currency_code`, `journal_id`, `idempotency_key_id`) are immutable.

### Reversal Balance Policy & Transactional Idempotency (`POST /api/v1/transfers/:transferId/reverse`)

- **Account Locking & Balance Check:** Locks the `transfers` row (`FOR UPDATE`), locks both accounts in deterministic UUID order (`ORDER BY id ASC FOR UPDATE`), and computes the recipient account's authoritative available balance (`ledgerBalanceMinor - activeHoldsMinor`) inside the transaction.
- **Overdraft Prevention on Reversal:** If `destination.allow_negative_balance` is `false` and `availableBalanceMinor < amountMinor` (e.g., recipient spent funds or has active holds), the reversal is rejected with `422 INSUFFICIENT_REVERSAL_FUNDS` and the entire transaction rolls back cleanly (original transfer remains `COMPLETED`, original journal remains `POSTED`, zero reversal entries created). Accounts with explicit `allow_negative_balance = true` preserve that policy.
- **Transactional Reversal Idempotency:** When an `Idempotency-Key` header is supplied, it is scoped to `user:<adminId>:POST:/api/v1/transfers/<transferId>/reverse`, hashes `{ transferId, reason }`, persists atomically inside the reversal transaction, replays `200` (`X-Idempotency-Replayed: true`) on matching retries, and returns `409 IDEMPOTENCY_CONFLICT` on conflicting payloads.

### Error Codes

- `400 VALIDATION_ERROR`: missing/invalid `Idempotency-Key`, invalid UUID, non-positive or decimal `amountMinor`, same source & destination.
- `403 FORBIDDEN`: caller does not own source account or lacks `ADMIN` role for reversal.
- `404 NOT_FOUND`: source, destination, or transfer not found.
- `409 IDEMPOTENCY_CONFLICT` / `TRANSFER_ALREADY_REVERSED`.
- `422 INSUFFICIENT_FUNDS` / `INSUFFICIENT_REVERSAL_FUNDS` / `CURRENCY_MISMATCH` / `ACCOUNT_NOT_ACTIVE`.

---

## 2. Python Financial Calculations (Assessment 05)

Located in `apps/analytics-service/app/calculations.py`.

- **Monetary Arithmetic:** 100% `decimal.Decimal`. Binary `float`, `bool`, `NaN`, `Infinity`, empty/malformed strings, and invalid negative/zero inputs raise `FinancialCalculationError`.
- **Rounding Policy:** Default `ROUND_HALF_EVEN` (banker's rounding) quantized to explicit currency precision (`USD=2`, `EUR=2`, `GBP=2`, `INR=2`, `JPY=0`, `KWD=3`, or validated custom precision `0..6`). Callers may explicitly select `ROUND_HALF_UP`, `ROUND_DOWN`, or `ROUND_UP`.
- **Capabilities:** Configurable fee calculation (`calculate_fee`), simple & compound interest (`calculate_simple_interest`, `calculate_compound_interest`), single-currency statement aggregation (`aggregate_statement`), and reconciliation (`reconcile_totals`).
- **Benchmark (`run_calculation_benchmark`):** Executes `N` deterministic `calculate_fee("199.99", "USD", percentage_rate="0.015", fixed_fee="0.30")` iterations using `perf_counter()` and verifies the exact sum (`3.30 * N`) with zero rounding drift.

---

## 3. FastAPI Risk Analytics Service (Assessment 06)

Located in `apps/analytics-service/app/{main.py,risk.py,schemas.py}`.

- **Endpoints:**
  - `GET /health`, `GET /ready`
  - `GET /api/v1/risk/sample-dataset` — Deterministic PII-free synthetic dataset.
  - `POST /api/v1/risk/analyze` — Rule-based risk scoring (`RULE_BASED_HEURISTICS_V1`).
  - `POST /api/v1/reports/operations` — Operations summary (status breakdown, failure rate, exact `Decimal` currency volumes).
- **Methodology & Interpretation:** Purely deterministic, configurable rule-based heuristics (NOT a trained ML model): `HIGH_VELOCITY` (+30), `HIGH_VALUE_TRANSACTION` (+25), `REPEATED_FAILURES` (+25), `FREQUENCY_SPIKE` (+20), `REPEATED_PATTERN` (+20), capped at `100` (`0–24 LOW_RISK`, `25–59 REVIEW_RECOMMENDED`, `60–100 HIGH_RISK_ALERT`). Risk flags are review indicators and **never** proof of fraud.

### Sample Risk Request & Response

```json
// POST /api/v1/risk/analyze
{
  "transactions": [
    {
      "transaction_id": "SYN-TX-003",
      "account_id": "ACCT-SYN-B",
      "counterparty_id": "MERCH-SYN-99",
      "amount": "7500.00",
      "currency_code": "USD",
      "status": "POSTED",
      "occurred_at": "2026-12-09T10:35:00Z"
    }
  ]
}
```

Returns `200 OK` with `overall_risk_score: 25`, `risk_band: "REVIEW_RECOMMENDED"`, and `HIGH_VALUE_TRANSACTION` flag with human-readable explanation and non-fraud disclaimer.

---

## 4. Known Limitations & Deferred AI Extensions

- **AI/Agentic Extensions (Deferred):** Python AI knowledge/embedding pipelines (Assessment 05 AI extension), FastAPI LLM/RAG retrieval service (Assessment 06 AI extension), and stateful agentic workflows (Assessment 07 AI extension) are intentionally deferred and tracked honestly in `docs/assessments/traceability-matrix.md`.
- **Express ↔ FastAPI Synchronous Risk Hook:** Transfers do not yet call FastAPI risk scoring inline; cross-service orchestration & payment integrations belong to Assessment 08.
