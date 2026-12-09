# FinCore — Financial Database Design & Double-Entry Ledger Architecture

> **Scope:** Authoritative database design for **Milestone 1 / Assessment 03 (Double-entry ledger database)** and its integrated AI extension (**AI-ready data models, embeddings, and retrieval**). All data is synthetic; no real funds or banking credentials are stored.

## 1. Entity Relationship Diagram

```mermaid
erDiagram
    CURRENCIES ||--o{ FINANCIAL_ACCOUNTS : "denominates"
    CURRENCIES ||--o{ LEDGER_ENTRIES : "denominates"
    CURRENCIES ||--o{ ACCOUNT_HOLDS : "denominates"
    CURRENCIES ||--o{ SETTLEMENT_RECORDS : "denominates"

    CUSTOMERS ||--o{ FINANCIAL_ACCOUNTS : "owns"
    CUSTOMERS ||--o{ AI_DOCUMENTS : "owns_private"

    IDEMPOTENCY_KEYS ||--o| LEDGER_JOURNALS : "deduplicates"

    LEDGER_JOURNALS ||--o{ LEDGER_ENTRIES : "contains"
    LEDGER_JOURNALS ||--o| LEDGER_JOURNALS : "reverses"
    LEDGER_JOURNALS ||--o| ACCOUNT_HOLDS : "captures"
    LEDGER_JOURNALS ||--o{ SETTLEMENT_RECORDS : "settles"

    FINANCIAL_ACCOUNTS ||--o{ LEDGER_ENTRIES : "records"
    FINANCIAL_ACCOUNTS ||--o{ ACCOUNT_HOLDS : "reserves"
    FINANCIAL_ACCOUNTS ||--o{ SETTLEMENT_RECORDS : "tracks"

    AI_DOCUMENTS ||--o{ AI_DOCUMENT_CHUNKS : "splits_into"

    CURRENCIES {
        char3 code PK
        varchar name
        smallint minor_units
        boolean is_active
    }

    CUSTOMERS {
        uuid id PK
        varchar external_reference UK
        varchar full_name
        varchar email UK
        enum status
    }

    FINANCIAL_ACCOUNTS {
        uuid id PK
        varchar account_number UK
        uuid customer_id FK
        enum account_type
        enum normal_balance
        char3 currency_code FK
        enum status
        boolean allow_negative_balance
    }

    LEDGER_JOURNALS {
        uuid id PK
        varchar reference_id UK
        uuid idempotency_key_id FK
        enum journal_type
        enum status
        uuid reversal_of_journal_id FK
        timestamptz posted_at
        varchar correlation_id
    }

    LEDGER_ENTRIES {
        uuid id PK
        uuid journal_id FK
        uuid account_id FK
        enum direction
        bigint amount_minor
        char3 currency_code FK
        int line_number
        timestamptz posted_at
    }

    ACCOUNT_HOLDS {
        uuid id PK
        uuid account_id FK
        varchar reference_id UK
        bigint amount_minor
        char3 currency_code FK
        enum status
        uuid captured_journal_id FK
        timestamptz released_at
        timestamptz captured_at
    }

    SETTLEMENT_RECORDS {
        uuid id PK
        varchar settlement_reference UK
        varchar provider_name
        varchar external_reference
        uuid journal_id FK
        uuid account_id FK
        bigint amount_minor
        char3 currency_code FK
        enum status
        timestamptz settled_at
    }

    AUDIT_EVENTS {
        uuid id PK
        varchar actor_id
        enum actor_type
        varchar action
        varchar resource_type
        varchar resource_id
        varchar correlation_id
        jsonb metadata
        timestamptz created_at
    }

    IDEMPOTENCY_KEYS {
        uuid id PK
        varchar scope
        varchar key
        char64 request_hash
        enum status
        int response_status_code
        timestamptz expires_at
    }

    AI_DOCUMENTS {
        uuid id PK
        enum source_type
        varchar source_reference
        int content_version
        enum access_scope
        uuid owner_customer_id FK
        text_array allowed_roles
        enum reindex_status
        timestamptz retention_until
    }

    AI_DOCUMENT_CHUNKS {
        uuid id PK
        uuid document_id FK
        int chunk_index
        text content_text
        int token_count
        varchar embedding_model
        varchar embedding_version
        int embedding_dimensions
        float8_array embedding_vector
    }
```

## 2. Database Schema Overview

| Domain                             | Tables                                          | Purpose                                                                                                                                       |
| ---------------------------------- | ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| **Customer & Account Foundations** | `currencies`, `customers`, `financial_accounts` | Explicit ISO-4217 currency precision policy, customer entities, and customer/system accounts with `ON DELETE RESTRICT` referential integrity. |
| **Double-Entry Ledger**            | `ledger_journals`, `ledger_entries`             | Transaction journal headers and immutable debit/credit ledger lines enforcing balanced posting at commit.                                     |
| **Holds & Settlements**            | `account_holds`, `settlement_records`           | Pre-posting balance reservations (holds) and external sandbox rail settlement tracking, cleanly separated from posted ledger lines.           |
| **Audit Trail**                    | `audit_events`                                  | Append-only audit log capturing actor, action, resource, correlation ID, and sanitized metadata for incident reconstruction.                  |
| **Idempotency & Concurrency**      | `idempotency_keys`                              | Request deduplication scoped by `(scope, key)` with SHA-256 `request_hash`, lock window, and cached response metadata.                        |
| **AI-Ready Retrieval**             | `ai_documents`, `ai_document_chunks`            | Authorization-scoped, versioned document and chunk metadata supporting retention, re-indexing, and portable embedding storage.                |

## 3. Ledger Posting Lifecycle & Double-Entry Invariants

### Posting Lifecycle

1. A posting operation starts a PostgreSQL ACID transaction (`BEGIN`).
2. It inserts the `ledger_journals` row strictly in `DRAFT` status, then inserts all constituent `ledger_entries` rows (`amount_minor > 0`, valid `DEBIT`/`CREDIT` direction, matching account currency).
3. On each `INSERT` or `UPDATE` on `ledger_entries`, `trg_ledger_entries_validate_insert` and `trg_ledger_entries_validate_update` acquire `FOR SHARE` row locks on the referenced account and journal(s) and immediately verify:
   - The referenced account exists and is not `CLOSED`.
   - `ledger_entries.currency_code` matches `financial_accounts.currency_code`.
   - The destination (and, on cross-journal `UPDATE`, source) journal exists and is strictly in `DRAFT` status (rejecting any `INSERT` or `UPDATE` targeting `POSTED`, `VOIDED`, or `REVERSED` journals).
4. Within the same transaction, the journal transitions `DRAFT → POSTED` with `posted_at`. At `COMMIT` time, the deferred constraint triggers (`trg_ledger_journals_balanced` and `trg_ledger_entries_balanced`) execute atomically to verify:
   - The posted journal has **at least 2 ledger entries**.
   - For **every currency** present in the journal, $\sum \text{DEBIT} = \sum \text{CREDIT}$.
5. If any check fails, PostgreSQL aborts and rolls back the entire transaction—zero partial rows persist.

### Why Deferred Constraint Triggers Instead of a Normal `CHECK` Constraint?

- A standard PostgreSQL `CHECK` constraint only inspects a single row at the instant of insertion/update and cannot aggregate across multiple `ledger_entries` rows.
- A **non-deferred** `AFTER INSERT` trigger fails on row 1 of a 2-row journal because the balancing counterpart row has not been inserted yet.
- **`CREATE CONSTRAINT TRIGGER ... DEFERRABLE INITIALLY DEFERRED`** evaluates the multi-row sum right before `COMMIT` inside the same ACID transaction.
- **Concurrency Safety:** Every new journal has its own unique UUID (`journal_id`). Under PostgreSQL MVCC (`READ COMMITTED` or higher), uncommitted entries are invisible to other transactions until `COMMIT`, and the deferred constraint trigger validates the complete journal before `COMMIT` completes. Thus, no concurrent reader or writer can ever observe an unbalanced posted journal.

## 4. Monetary Representation & Currency Policy

- **Integer Minor Units (`BIGINT`):** All monetary amounts (`ledger_entries.amount_minor`, `account_holds.amount_minor`, `settlement_records.amount_minor`) use exact 64-bit signed integers (`BIGINT`) with `CHECK (amount_minor > 0)`. Binary floating-point (`FLOAT`/`DOUBLE`) is never used for money.
- **Explicit Currency Precision:** The `currencies` table stores `minor_units` (`0..6`) per ISO-4217 code (`^[A-Z]{3}$`). FinCore does **not** assume every currency has 2 decimal places: e.g., `USD` has `2` minor units, `JPY` has `0`, and `KWD` has `3`.

## 5. Immutability Enforcement & Reversal Strategy

- **Immutable Ledger Entries:** `trg_ledger_entries_immutable` (`BEFORE UPDATE OR DELETE ON ledger_entries`, acquiring `FOR SHARE` on `OLD.journal_id`) rejects any modification or deletion of entries belonging to a `POSTED` or `REVERSED` journal.
- **Account Currency Immutability After Activity:** `trg_financial_accounts_protect_currency` (`BEFORE UPDATE OF currency_code ON financial_accounts`) rejects changing an account's `currency_code` once any `ledger_entries`, `account_holds`, or `settlement_records` row exists for that account (including historical/terminal holds and failed settlements). Because `fn_validate_ledger_entry_insert()`, `fn_enforce_account_hold_rules()`, and `fn_enforce_settlement_rules()` all acquire `FOR SHARE` on `financial_accounts.id`, concurrent entry, hold, or settlement writes serialize safely against account currency updates without deadlock risk.
- **Immutable Journal Core Fields & Reversal Integrity:** `trg_ledger_journals_lifecycle` (`BEFORE INSERT OR UPDATE OR DELETE ON ledger_journals`) forbids deleting `POSTED`/`REVERSED` journals, forbids mutating core fields of `POSTED` journals, rejects posting a `REVERSAL` journal unless its original journal is `POSTED` (locking the original row `FOR UPDATE`), and rejects transitioning `POSTED → REVERSED` unless a corresponding `POSTED` reversal journal already exists (`FOR SHARE`).
- **Append-Only Audit Trail:** `trg_audit_events_immutable` unconditionally rejects `UPDATE` and `DELETE` on `audit_events`.
- **Reversal Strategy:** Corrections never edit or delete posted entries. Instead, a new journal with `journal_type = 'REVERSAL'` and `reversal_of_journal_id = <original_id>` posts opposite debit/credit entries atomically and transitions the original journal to `REVERSED`. A `UNIQUE` constraint on `reversal_of_journal_id` prevents double-reversing the same journal.

## 6. Holds vs. Ledger Balances & Settlement Lifecycle

- **Ledger Balance:** Derived strictly from posted/reversed `ledger_entries` according to each account's `normal_balance` (`CREDIT - DEBIT` for `CUSTOMER_WALLET` liability accounts; `DEBIT - CREDIT` for `SYSTEM_TREASURY` asset accounts).
- **Available Balance:** $\text{Available Balance} = \text{Ledger Balance} - \sum \text{Active Holds}$.
- **Holds Are Not Posted Ledger Entries:** An `account_holds` row reserves funds without creating a ledger journal. When captured, the hold transitions `ACTIVE → CAPTURED` and links to the newly posted journal via `captured_journal_id`. Terminal states (`CAPTURED`, `RELEASED`, `EXPIRED`) cannot transition further (`trg_account_holds_rules`).
- **Settlement Lifecycle:** `settlement_records` tracks external sandbox rail settlement independently of internal ledger posting, enforcing `PENDING → SUBMITTED → SETTLED | FAILED` and `SETTLED → REVERSED` via `trg_settlement_records_rules`, and preventing duplicate provider references via `UNIQUE (provider_name, external_reference)`.

## 7. Idempotency & Concurrency Strategy

- **Idempotency Foundation:** `idempotency_keys` enforces `UNIQUE (scope, key)` with a SHA-256 `request_hash`, `status` (`IN_PROGRESS`, `COMPLETED`, `FAILED`), `locked_until`, and `expires_at`. `ledger_journals.idempotency_key_id` is `UNIQUE`, guaranteeing at most one journal per idempotency key.
- **Row-Level Locking Plan (Assessment 07 Transfer Engine):**
  - While Milestone 1 enforces journal-level balance and immutability atomically, **overdraft prevention under concurrent debits** requires serializing concurrent balance checks on the same `financial_accounts` row.
  - In Assessment 07 (_Transfer consistency engine_), every transfer debit transaction will acquire row-level locks (`SELECT id FROM financial_accounts WHERE id IN (...) ORDER BY id FOR UPDATE`) in deterministic UUID order (preventing deadlocks), verify `available_balance >= debit_amount` (unless `allow_negative_balance = true`), and post the balanced journal within the same transaction.

## 8. Indexing Decisions

- `ledger_entries(account_id, posted_at)` — Fast account statement and ledger balance aggregation.
- `ledger_entries(journal_id)` + `UNIQUE (journal_id, line_number)` — Fast journal lookups and deferred balance trigger aggregation.
- `account_holds(account_id, status)` — Fast active-hold summation for available balance calculation.
- `ledger_journals(status, posted_at)` and `(correlation_id)` — Reconciliation queries and end-to-end trace correlation.
- `audit_events(resource_type, resource_id)`, `(correlation_id)`, `(actor_id, created_at)` — Fast security investigation and incident reconstruction.
- `ai_documents(access_scope, owner_customer_id)` and `(reindex_status)` — Fast authorization-scoped retrieval filtering and re-indexing scans.

## 9. AI-Ready Data Structures & `pgvector` Evaluation

- **Authorization-First Metadata:** `ai_documents` stores `access_scope` (`PUBLIC_POLICY`, `CUSTOMER_PRIVATE`, `INTERNAL_OPERATIONS`, `RISK_RESTRICTED`), `owner_customer_id` (enforced non-null when `CUSTOMER_PRIVATE` via `CHECK` constraint), `allowed_roles`, `content_version`, `retention_until`, and `reindex_status`. Every retrieval query filters by `access_scope`, `owner_customer_id`, and `allowed_roles` inside PostgreSQL before chunks reach any LLM.
- **`pgvector` Evaluation (Verified Empirically):**
  - Inspected `pg_available_extensions` in the running `postgres:16-alpine` container (`PostgreSQL 16.16`): `pgcrypto` and `uuid-ossp` are installed, while **`vector` (`pgvector`) is not bundled** in `postgres:16-alpine`.
  - **Decision:** Keep the clean official `postgres:16-alpine` baseline in Milestone 1 and store chunk embedding metadata (`embedding_model`, `embedding_version`, `embedding_dimensions`, and portable `DOUBLE PRECISION[]` `embedding_vector` with a dimension-consistency `CHECK` constraint) in `ai_document_chunks`.
  - **Upgrade Path (Assessments 05–06):** When the Python embedding pipeline is implemented, upgrade the Compose image to `pgvector/pgvector:pg16`, run an additive migration enabling `CREATE EXTENSION IF NOT EXISTS vector`, and add a native `vector(N)` column + HNSW index without breaking existing relational or authorization contracts.
  - Vector similarity search is **not** claimed as implemented in Milestone 1.

## 10. Migration & Testing Instructions

```bash
# 1. Start local PostgreSQL 16 (loopback-only; override POSTGRES_PORT if 5432 is in use)
POSTGRES_PORT=5433 docker-compose up -d postgres

# 2. Validate Prisma schema and apply migrations
DATABASE_URL="postgresql://fincore_user:replace_with_local_postgres_password@127.0.0.1:5433/fincore_dev?schema=public" \
  npm run prisma:validate --workspace=@fincore/backend

DATABASE_URL="postgresql://fincore_user:replace_with_local_postgres_password@127.0.0.1:5433/fincore_dev?schema=public" \
  npm run prisma:migrate:deploy --workspace=@fincore/backend

# 3. Run real-PostgreSQL database integration test suite
DATABASE_URL="postgresql://fincore_user:replace_with_local_postgres_password@127.0.0.1:5433/fincore_dev?schema=public" \
  npm test --workspace=@fincore/backend
```

## 11. Known Limitations & Assumptions

1. **Non-Negative Wallet Balance Under Concurrent Debits:** Enforced via deterministic `SELECT ... FOR UPDATE` account locking in Assessment 07 (_Transfer consistency engine_), not via a cached mutable balance column in Milestone 1 (avoiding premature denormalization before transfer orchestration is designed).
2. **Authentication & Role Tables:** `customers` intentionally omits passwords, sessions, and MFA fields; those belong to Assessment 04 (_Financial identity and authorization_).
3. **Vector Indexing (`pgvector`):** Metadata and authorization boundaries are implemented and tested; native `pgvector` similarity indexing is deferred to Assessments 05–06 when the Python embedding pipeline is built.
4. **Loopback Port Override:** On workstations where port `5432` is already allocated, `POSTGRES_PORT` can be overridden (e.g. `5433`) via environment variable while binding strictly to `127.0.0.1`.
