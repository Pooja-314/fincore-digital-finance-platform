# FinCore — Initial Database Architecture & Financial Data Integrity Principles

> **Milestone 0 Scope Note:** This document establishes the authoritative data integrity principles for FinCore. No database tables or Prisma migrations are created during Milestone 0; schema modeling and migrations begin in Assessment 03 (_Double-entry ledger database_).

## 1. Authoritative Financial Data Integrity Principles

1. **Double-Entry Ledger Accounting**
   - Every monetary movement is recorded as a balanced journal containing at least two ledger entries (debits and credits) per currency.
   - Invariant: For every posted journal $J$ and currency $C$, $\sum \text{debits}(J, C) = \sum \text{credits}(J, C)$.
   - Account balances are mathematically derivable from posted ledger entries; any cached balance column must be updated atomically in the same transaction and reconcilable against the ledger sum.

2. **Immutable Ledger Entries**
   - Posted ledger entries are append-only (`INSERT` only). `UPDATE` and `DELETE` operations on posted ledger rows are forbidden at both the application layer and via database constraints/triggers.

3. **Atomic Financial Operations**
   - All multi-step financial mutations (e.g., creating a transfer record, inserting debit/credit ledger lines, recording the idempotency outcome, and appending an audit event) execute within a single PostgreSQL ACID transaction. Partial commits are impossible.

4. **Idempotency for Requests and Payment Events**
   - Mutating financial endpoints require client-supplied `Idempotency-Key` values scoped by `(actor_id, endpoint, idempotency_key)` with a request-body hash check.
   - Replaying the same key with the same payload returns the stored original response; reusing a key with a different payload returns `409 Conflict` / `422 Unprocessable Entity`.
   - External sandbox payment webhooks are deduplicated by `(provider, external_event_id)` via a unique database constraint.

5. **Explicit Transaction State Transitions**
   - Transfers and payment intents follow an explicit, validated finite state machine (e.g., `INITIATED → PENDING_RISK → AUTHORIZED → POSTED` or `INITIATED → FAILED`, `POSTED → REVERSED`).
   - Illegal transitions (e.g., `FAILED → POSTED` or double-posting `POSTED → POSTED`) are rejected at the domain and persistence layers.

6. **Safe Concurrent Transfer Handling**
   - Concurrent debits against the same wallet/account are serialized deterministically using PostgreSQL row-level locking (`SELECT ... FOR UPDATE` in deterministic account-ID order to prevent deadlocks) and/or `SERIALIZABLE` isolation with bounded retry on serialization failure (`40001`).
   - Database `CHECK` constraints prevent negative balances on non-credit customer wallets.

7. **Appropriate Monetary Precision**
   - Floating-point types (`FLOAT`, `DOUBLE`, IEEE-754 JS `number` for fractional currency) are strictly forbidden for monetary storage and arithmetic.
   - PostgreSQL stores monetary amounts as exact integer minor units (`BIGINT`, e.g., cents) paired with ISO-4217 currency codes (`CHAR(3)`), or `NUMERIC(19, 4)` where sub-minor-unit rates/fees are required.

8. **Decimal Arithmetic for Python Financial Calculations**
   - All Python financial calculations (fees, interest, amortization, FX conversion, splits, reconciliation totals) use `decimal.Decimal` with explicit precision context and documented rounding modes (`ROUND_HALF_EVEN` / banker's rounding or explicit contract rounding). `float` is forbidden in financial formulas.

9. **Audit History for Important Changes**
   - Security-sensitive and financial-governance actions (role changes, account freezes, transfer approvals/rejections, AI human-approval decisions, reversal authorizations) write immutable audit records capturing `actor_id`, `action`, `resource_type`, `resource_id`, `correlation_id`, `before/after` metadata, and UTC timestamp.

10. **Reconciliation and Reversal Support**
    - Corrections never mutate or delete posted ledger entries. Instead, FinCore creates a linked **reversal journal** with opposite debit/credit entries referencing `original_journal_id`.
    - Scheduled and on-demand reconciliation checks compare account summary balances against ledger entry aggregates and compare internal payment records against sandbox provider settlement reports.

## 2. AI-Ready Data Modeling Principles (Assessment 03 Extension)

- Retrieval documents, policy snippets, and transaction summaries stored for AI retrieval carry explicit `tenant_id` / `owner_id`, `access_scope`, `source_version`, and `created_at` metadata.
- Embeddings (via `pgvector` or isolated retrieval tables introduced in Assessment 03) never store raw secrets, unmasked PII, or credentials.
- Every AI interaction log and human-approval decision links back to the exact prompt version, model identifier, and evidence record IDs.
