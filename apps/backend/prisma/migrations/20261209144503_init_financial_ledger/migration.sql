-- CreateEnum
CREATE TYPE "CustomerStatus" AS ENUM ('ACTIVE', 'SUSPENDED', 'CLOSED');

-- CreateEnum
CREATE TYPE "AccountType" AS ENUM ('CUSTOMER_WALLET', 'SYSTEM_TREASURY', 'SYSTEM_FEES', 'SYSTEM_CLEARING', 'SYSTEM_SUSPENSE');

-- CreateEnum
CREATE TYPE "AccountStatus" AS ENUM ('ACTIVE', 'FROZEN', 'CLOSED');

-- CreateEnum
CREATE TYPE "EntryDirection" AS ENUM ('DEBIT', 'CREDIT');

-- CreateEnum
CREATE TYPE "JournalType" AS ENUM ('TRANSFER', 'DEPOSIT', 'WITHDRAWAL', 'FEE', 'SETTLEMENT', 'REVERSAL', 'ADJUSTMENT');

-- CreateEnum
CREATE TYPE "JournalStatus" AS ENUM ('DRAFT', 'POSTED', 'VOIDED', 'REVERSED');

-- CreateEnum
CREATE TYPE "HoldStatus" AS ENUM ('ACTIVE', 'CAPTURED', 'RELEASED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "SettlementStatus" AS ENUM ('PENDING', 'SUBMITTED', 'SETTLED', 'FAILED', 'REVERSED');

-- CreateEnum
CREATE TYPE "ActorType" AS ENUM ('CUSTOMER', 'OPERATOR', 'SYSTEM', 'AI_AGENT');

-- CreateEnum
CREATE TYPE "IdempotencyStatus" AS ENUM ('IN_PROGRESS', 'COMPLETED', 'FAILED');

-- CreateEnum
CREATE TYPE "AiSourceType" AS ENUM ('POLICY_DOC', 'LEDGER_SUMMARY', 'DISPUTE_CASE', 'RUNBOOK', 'FAQ');

-- CreateEnum
CREATE TYPE "AiAccessScope" AS ENUM ('PUBLIC_POLICY', 'CUSTOMER_PRIVATE', 'INTERNAL_OPERATIONS', 'RISK_RESTRICTED');

-- CreateEnum
CREATE TYPE "AiReindexStatus" AS ENUM ('PENDING', 'INDEXED', 'STALE', 'FAILED', 'ARCHIVED');

-- CreateTable
CREATE TABLE "currencies" (
    "code" CHAR(3) NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "minor_units" SMALLINT NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "currencies_pkey" PRIMARY KEY ("code")
);

-- CreateTable
CREATE TABLE "customers" (
    "id" UUID NOT NULL,
    "external_reference" VARCHAR(100) NOT NULL,
    "full_name" VARCHAR(200) NOT NULL,
    "email" VARCHAR(255) NOT NULL,
    "status" "CustomerStatus" NOT NULL DEFAULT 'ACTIVE',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "customers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "financial_accounts" (
    "id" UUID NOT NULL,
    "account_number" VARCHAR(40) NOT NULL,
    "customer_id" UUID,
    "account_type" "AccountType" NOT NULL,
    "normal_balance" "EntryDirection" NOT NULL,
    "currency_code" CHAR(3) NOT NULL,
    "status" "AccountStatus" NOT NULL DEFAULT 'ACTIVE',
    "allow_negative_balance" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "financial_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ledger_journals" (
    "id" UUID NOT NULL,
    "reference_id" VARCHAR(120) NOT NULL,
    "idempotency_key_id" UUID,
    "journal_type" "JournalType" NOT NULL,
    "status" "JournalStatus" NOT NULL DEFAULT 'DRAFT',
    "description" VARCHAR(500) NOT NULL,
    "reversal_of_journal_id" UUID,
    "posted_at" TIMESTAMPTZ(6),
    "correlation_id" VARCHAR(120) NOT NULL,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "ledger_journals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ledger_entries" (
    "id" UUID NOT NULL,
    "journal_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "direction" "EntryDirection" NOT NULL,
    "amount_minor" BIGINT NOT NULL,
    "currency_code" CHAR(3) NOT NULL,
    "line_number" INTEGER NOT NULL,
    "posted_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ledger_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "account_holds" (
    "id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "reference_id" VARCHAR(120) NOT NULL,
    "amount_minor" BIGINT NOT NULL,
    "currency_code" CHAR(3) NOT NULL,
    "status" "HoldStatus" NOT NULL DEFAULT 'ACTIVE',
    "reason" VARCHAR(255) NOT NULL,
    "captured_journal_id" UUID,
    "expires_at" TIMESTAMPTZ(6),
    "released_at" TIMESTAMPTZ(6),
    "captured_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "account_holds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "settlement_records" (
    "id" UUID NOT NULL,
    "settlement_reference" VARCHAR(120) NOT NULL,
    "provider_name" VARCHAR(80) NOT NULL,
    "external_reference" VARCHAR(120),
    "journal_id" UUID,
    "account_id" UUID NOT NULL,
    "amount_minor" BIGINT NOT NULL,
    "currency_code" CHAR(3) NOT NULL,
    "status" "SettlementStatus" NOT NULL DEFAULT 'PENDING',
    "submitted_at" TIMESTAMPTZ(6),
    "settled_at" TIMESTAMPTZ(6),
    "failed_at" TIMESTAMPTZ(6),
    "failure_reason" VARCHAR(500),
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "settlement_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_events" (
    "id" UUID NOT NULL,
    "actor_id" VARCHAR(120),
    "actor_type" "ActorType" NOT NULL,
    "action" VARCHAR(120) NOT NULL,
    "resource_type" VARCHAR(80) NOT NULL,
    "resource_id" VARCHAR(120) NOT NULL,
    "correlation_id" VARCHAR(120) NOT NULL,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "idempotency_keys" (
    "id" UUID NOT NULL,
    "scope" VARCHAR(120) NOT NULL,
    "key" VARCHAR(160) NOT NULL,
    "request_hash" CHAR(64) NOT NULL,
    "status" "IdempotencyStatus" NOT NULL DEFAULT 'IN_PROGRESS',
    "response_status_code" INTEGER,
    "response_body" JSONB,
    "locked_until" TIMESTAMPTZ(6),
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "idempotency_keys_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_documents" (
    "id" UUID NOT NULL,
    "source_type" "AiSourceType" NOT NULL,
    "source_reference" VARCHAR(200) NOT NULL,
    "title" VARCHAR(255) NOT NULL,
    "content_version" INTEGER NOT NULL DEFAULT 1,
    "content_hash" CHAR(64) NOT NULL,
    "access_scope" "AiAccessScope" NOT NULL,
    "owner_customer_id" UUID,
    "allowed_roles" TEXT[],
    "retention_until" TIMESTAMPTZ(6),
    "reindex_status" "AiReindexStatus" NOT NULL DEFAULT 'PENDING',
    "last_indexed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "ai_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_document_chunks" (
    "id" UUID NOT NULL,
    "document_id" UUID NOT NULL,
    "chunk_index" INTEGER NOT NULL,
    "content_text" TEXT NOT NULL,
    "token_count" INTEGER NOT NULL,
    "content_hash" CHAR(64) NOT NULL,
    "embedding_model" VARCHAR(120),
    "embedding_version" VARCHAR(60),
    "embedding_dimensions" INTEGER,
    "embedding_vector" DOUBLE PRECISION[] DEFAULT ARRAY[]::DOUBLE PRECISION[],
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "ai_document_chunks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "customers_external_reference_key" ON "customers"("external_reference");

-- CreateIndex
CREATE UNIQUE INDEX "customers_email_key" ON "customers"("email");

-- CreateIndex
CREATE INDEX "customers_status_idx" ON "customers"("status");

-- CreateIndex
CREATE UNIQUE INDEX "financial_accounts_account_number_key" ON "financial_accounts"("account_number");

-- CreateIndex
CREATE INDEX "financial_accounts_customer_id_idx" ON "financial_accounts"("customer_id");

-- CreateIndex
CREATE INDEX "financial_accounts_currency_code_status_idx" ON "financial_accounts"("currency_code", "status");

-- CreateIndex
CREATE INDEX "financial_accounts_account_type_currency_code_idx" ON "financial_accounts"("account_type", "currency_code");

-- CreateIndex
CREATE UNIQUE INDEX "ledger_journals_reference_id_key" ON "ledger_journals"("reference_id");

-- CreateIndex
CREATE UNIQUE INDEX "ledger_journals_idempotency_key_id_key" ON "ledger_journals"("idempotency_key_id");

-- CreateIndex
CREATE UNIQUE INDEX "ledger_journals_reversal_of_journal_id_key" ON "ledger_journals"("reversal_of_journal_id");

-- CreateIndex
CREATE INDEX "ledger_journals_status_posted_at_idx" ON "ledger_journals"("status", "posted_at");

-- CreateIndex
CREATE INDEX "ledger_journals_correlation_id_idx" ON "ledger_journals"("correlation_id");

-- CreateIndex
CREATE INDEX "ledger_journals_journal_type_created_at_idx" ON "ledger_journals"("journal_type", "created_at");

-- CreateIndex
CREATE INDEX "ledger_entries_journal_id_idx" ON "ledger_entries"("journal_id");

-- CreateIndex
CREATE INDEX "ledger_entries_account_id_posted_at_idx" ON "ledger_entries"("account_id", "posted_at");

-- CreateIndex
CREATE INDEX "ledger_entries_currency_code_idx" ON "ledger_entries"("currency_code");

-- CreateIndex
CREATE UNIQUE INDEX "ledger_entries_journal_id_line_number_key" ON "ledger_entries"("journal_id", "line_number");

-- CreateIndex
CREATE UNIQUE INDEX "account_holds_reference_id_key" ON "account_holds"("reference_id");

-- CreateIndex
CREATE UNIQUE INDEX "account_holds_captured_journal_id_key" ON "account_holds"("captured_journal_id");

-- CreateIndex
CREATE INDEX "account_holds_account_id_status_idx" ON "account_holds"("account_id", "status");

-- CreateIndex
CREATE INDEX "account_holds_expires_at_idx" ON "account_holds"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "settlement_records_settlement_reference_key" ON "settlement_records"("settlement_reference");

-- CreateIndex
CREATE INDEX "settlement_records_status_created_at_idx" ON "settlement_records"("status", "created_at");

-- CreateIndex
CREATE INDEX "settlement_records_journal_id_idx" ON "settlement_records"("journal_id");

-- CreateIndex
CREATE INDEX "settlement_records_account_id_idx" ON "settlement_records"("account_id");

-- CreateIndex
CREATE UNIQUE INDEX "settlement_records_provider_name_external_reference_key" ON "settlement_records"("provider_name", "external_reference");

-- CreateIndex
CREATE INDEX "audit_events_resource_type_resource_id_idx" ON "audit_events"("resource_type", "resource_id");

-- CreateIndex
CREATE INDEX "audit_events_correlation_id_idx" ON "audit_events"("correlation_id");

-- CreateIndex
CREATE INDEX "audit_events_actor_id_created_at_idx" ON "audit_events"("actor_id", "created_at");

-- CreateIndex
CREATE INDEX "audit_events_created_at_idx" ON "audit_events"("created_at");

-- CreateIndex
CREATE INDEX "idempotency_keys_expires_at_idx" ON "idempotency_keys"("expires_at");

-- CreateIndex
CREATE INDEX "idempotency_keys_status_locked_until_idx" ON "idempotency_keys"("status", "locked_until");

-- CreateIndex
CREATE UNIQUE INDEX "idempotency_keys_scope_key_key" ON "idempotency_keys"("scope", "key");

-- CreateIndex
CREATE INDEX "ai_documents_access_scope_owner_customer_id_idx" ON "ai_documents"("access_scope", "owner_customer_id");

-- CreateIndex
CREATE INDEX "ai_documents_reindex_status_idx" ON "ai_documents"("reindex_status");

-- CreateIndex
CREATE INDEX "ai_documents_retention_until_idx" ON "ai_documents"("retention_until");

-- CreateIndex
CREATE UNIQUE INDEX "ai_documents_source_type_source_reference_content_version_key" ON "ai_documents"("source_type", "source_reference", "content_version");

-- CreateIndex
CREATE INDEX "ai_document_chunks_document_id_idx" ON "ai_document_chunks"("document_id");

-- CreateIndex
CREATE INDEX "ai_document_chunks_embedding_model_embedding_version_idx" ON "ai_document_chunks"("embedding_model", "embedding_version");

-- CreateIndex
CREATE UNIQUE INDEX "ai_document_chunks_document_id_chunk_index_key" ON "ai_document_chunks"("document_id", "chunk_index");

-- AddForeignKey
ALTER TABLE "financial_accounts" ADD CONSTRAINT "financial_accounts_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "financial_accounts" ADD CONSTRAINT "financial_accounts_currency_code_fkey" FOREIGN KEY ("currency_code") REFERENCES "currencies"("code") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_journals" ADD CONSTRAINT "ledger_journals_idempotency_key_id_fkey" FOREIGN KEY ("idempotency_key_id") REFERENCES "idempotency_keys"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_journals" ADD CONSTRAINT "ledger_journals_reversal_of_journal_id_fkey" FOREIGN KEY ("reversal_of_journal_id") REFERENCES "ledger_journals"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_journal_id_fkey" FOREIGN KEY ("journal_id") REFERENCES "ledger_journals"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_currency_code_fkey" FOREIGN KEY ("currency_code") REFERENCES "currencies"("code") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "account_holds" ADD CONSTRAINT "account_holds_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "account_holds" ADD CONSTRAINT "account_holds_currency_code_fkey" FOREIGN KEY ("currency_code") REFERENCES "currencies"("code") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "account_holds" ADD CONSTRAINT "account_holds_captured_journal_id_fkey" FOREIGN KEY ("captured_journal_id") REFERENCES "ledger_journals"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "settlement_records" ADD CONSTRAINT "settlement_records_journal_id_fkey" FOREIGN KEY ("journal_id") REFERENCES "ledger_journals"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "settlement_records" ADD CONSTRAINT "settlement_records_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "settlement_records" ADD CONSTRAINT "settlement_records_currency_code_fkey" FOREIGN KEY ("currency_code") REFERENCES "currencies"("code") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_documents" ADD CONSTRAINT "ai_documents_owner_customer_id_fkey" FOREIGN KEY ("owner_customer_id") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_document_chunks" ADD CONSTRAINT "ai_document_chunks_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "ai_documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- =============================================================================
-- FinCore Database-Level Financial Invariants, CHECK Constraints & Triggers
-- =============================================================================

-- 1. CHECK Constraints
ALTER TABLE "currencies"
  ADD CONSTRAINT "currencies_code_iso4217_chk" CHECK ("code" ~ '^[A-Z]{3}$'),
  ADD CONSTRAINT "currencies_minor_units_range_chk" CHECK ("minor_units" >= 0 AND "minor_units" <= 6);

ALTER TABLE "financial_accounts"
  ADD CONSTRAINT "financial_accounts_customer_ownership_chk" CHECK (
    ("account_type" = 'CUSTOMER_WALLET' AND "customer_id" IS NOT NULL)
    OR ("account_type" <> 'CUSTOMER_WALLET')
  );

ALTER TABLE "ledger_journals"
  ADD CONSTRAINT "ledger_journals_posted_at_chk" CHECK (
    ("status" IN ('POSTED', 'REVERSED') AND "posted_at" IS NOT NULL)
    OR ("status" IN ('DRAFT', 'VOIDED'))
  ),
  ADD CONSTRAINT "ledger_journals_reversal_link_chk" CHECK (
    ("journal_type" = 'REVERSAL' AND "reversal_of_journal_id" IS NOT NULL)
    OR ("journal_type" <> 'REVERSAL' AND "reversal_of_journal_id" IS NULL)
  ),
  ADD CONSTRAINT "ledger_journals_no_self_reversal_chk" CHECK (
    "reversal_of_journal_id" IS NULL OR "reversal_of_journal_id" <> "id"
  );

ALTER TABLE "ledger_entries"
  ADD CONSTRAINT "ledger_entries_amount_positive_chk" CHECK ("amount_minor" > 0),
  ADD CONSTRAINT "ledger_entries_line_number_positive_chk" CHECK ("line_number" > 0);

ALTER TABLE "account_holds"
  ADD CONSTRAINT "account_holds_amount_positive_chk" CHECK ("amount_minor" > 0),
  ADD CONSTRAINT "account_holds_released_at_chk" CHECK (
    ("status" = 'RELEASED' AND "released_at" IS NOT NULL) OR ("status" <> 'RELEASED')
  ),
  ADD CONSTRAINT "account_holds_captured_fields_chk" CHECK (
    ("status" = 'CAPTURED' AND "captured_at" IS NOT NULL AND "captured_journal_id" IS NOT NULL)
    OR ("status" <> 'CAPTURED')
  );

ALTER TABLE "settlement_records"
  ADD CONSTRAINT "settlement_records_amount_positive_chk" CHECK ("amount_minor" > 0),
  ADD CONSTRAINT "settlement_records_settled_at_chk" CHECK (
    ("status" = 'SETTLED' AND "settled_at" IS NOT NULL) OR ("status" <> 'SETTLED')
  ),
  ADD CONSTRAINT "settlement_records_failed_at_chk" CHECK (
    ("status" = 'FAILED' AND "failed_at" IS NOT NULL) OR ("status" <> 'FAILED')
  );

ALTER TABLE "ai_documents"
  ADD CONSTRAINT "ai_documents_content_version_positive_chk" CHECK ("content_version" > 0),
  ADD CONSTRAINT "ai_documents_private_owner_chk" CHECK (
    ("access_scope" = 'CUSTOMER_PRIVATE' AND "owner_customer_id" IS NOT NULL)
    OR ("access_scope" <> 'CUSTOMER_PRIVATE')
  );

ALTER TABLE "ai_document_chunks"
  ADD CONSTRAINT "ai_document_chunks_chunk_index_nonneg_chk" CHECK ("chunk_index" >= 0),
  ADD CONSTRAINT "ai_document_chunks_token_count_positive_chk" CHECK ("token_count" > 0),
  ADD CONSTRAINT "ai_document_chunks_embedding_dims_chk" CHECK (
    "embedding_dimensions" IS NULL
    OR (
      "embedding_dimensions" > 0
      AND (
        cardinality("embedding_vector") = 0
        OR cardinality("embedding_vector") = "embedding_dimensions"
      )
    )
  );

-- 2. Trigger: Validate ledger_entries on INSERT (account currency match, non-closed account, non-terminal journal)
CREATE OR REPLACE FUNCTION fn_validate_ledger_entry_insert()
RETURNS TRIGGER AS $$
DECLARE
  v_account_currency CHAR(3);
  v_account_status "AccountStatus";
  v_journal_status "JournalStatus";
BEGIN
  SELECT "currency_code", "status"
    INTO v_account_currency, v_account_status
    FROM "financial_accounts"
   WHERE "id" = NEW."account_id";

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Ledger entry references non-existent account %', NEW."account_id";
  END IF;

  IF v_account_status = 'CLOSED' THEN
    RAISE EXCEPTION 'Cannot post ledger entry to CLOSED account %', NEW."account_id";
  END IF;

  IF NEW."currency_code" <> v_account_currency THEN
    RAISE EXCEPTION 'Ledger entry currency (%) does not match account % currency (%)',
      NEW."currency_code", NEW."account_id", v_account_currency;
  END IF;

  SELECT "status"
    INTO v_journal_status
    FROM "ledger_journals"
   WHERE "id" = NEW."journal_id";

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Ledger entry references non-existent journal %', NEW."journal_id";
  END IF;

  IF v_journal_status IN ('VOIDED', 'REVERSED') THEN
    RAISE EXCEPTION 'Cannot insert ledger entry into % journal %', v_journal_status, NEW."journal_id";
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_ledger_entries_validate_insert
  BEFORE INSERT ON "ledger_entries"
  FOR EACH ROW
  EXECUTE FUNCTION fn_validate_ledger_entry_insert();

-- 3. Trigger: Enforce immutability of posted ledger entries
CREATE OR REPLACE FUNCTION fn_prevent_posted_ledger_entry_mutation()
RETURNS TRIGGER AS $$
DECLARE
  v_journal_status "JournalStatus";
BEGIN
  SELECT "status"
    INTO v_journal_status
    FROM "ledger_journals"
   WHERE "id" = OLD."journal_id";

  IF v_journal_status IN ('POSTED', 'REVERSED') THEN
    RAISE EXCEPTION 'Posted ledger entries are immutable and cannot be updated or deleted (journal %)', OLD."journal_id";
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_ledger_entries_immutable
  BEFORE UPDATE OR DELETE ON "ledger_entries"
  FOR EACH ROW
  EXECUTE FUNCTION fn_prevent_posted_ledger_entry_mutation();

-- 4. Trigger: Enforce ledger_journals lifecycle & immutability
CREATE OR REPLACE FUNCTION fn_enforce_journal_lifecycle()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."status" IN ('POSTED', 'REVERSED') THEN
      RAISE EXCEPTION 'Posted or reversed ledger journal % cannot be deleted', OLD."id";
    END IF;
    RETURN OLD;
  END IF;

  IF OLD."status" = 'POSTED' THEN
    IF NEW."status" NOT IN ('POSTED', 'REVERSED') THEN
      RAISE EXCEPTION 'Invalid journal state transition: POSTED -> % (journal %)', NEW."status", OLD."id";
    END IF;
    IF NEW."reference_id" <> OLD."reference_id"
       OR NEW."journal_type" <> OLD."journal_type"
       OR NEW."posted_at" IS DISTINCT FROM OLD."posted_at"
       OR NEW."reversal_of_journal_id" IS DISTINCT FROM OLD."reversal_of_journal_id" THEN
      RAISE EXCEPTION 'Core fields of POSTED journal % are immutable', OLD."id";
    END IF;
  ELSIF OLD."status" IN ('VOIDED', 'REVERSED') THEN
    IF NEW."status" <> OLD."status" THEN
      RAISE EXCEPTION 'Invalid journal state transition from terminal state % -> % (journal %)',
        OLD."status", NEW."status", OLD."id";
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_ledger_journals_lifecycle
  BEFORE UPDATE OR DELETE ON "ledger_journals"
  FOR EACH ROW
  EXECUTE FUNCTION fn_enforce_journal_lifecycle();

-- 5. Deferred Constraint Trigger: Enforce double-entry balance and minimum 2 entries at COMMIT
CREATE OR REPLACE FUNCTION fn_enforce_balanced_journal()
RETURNS TRIGGER AS $$
DECLARE
  v_journal_id UUID;
  v_status "JournalStatus";
  v_entry_count INTEGER;
  v_unbalanced RECORD;
BEGIN
  IF TG_TABLE_NAME = 'ledger_journals' THEN
    v_journal_id := NEW."id";
  ELSE
    v_journal_id := COALESCE(NEW."journal_id", OLD."journal_id");
  END IF;

  SELECT "status"
    INTO v_status
    FROM "ledger_journals"
   WHERE "id" = v_journal_id;

  IF NOT FOUND OR v_status NOT IN ('POSTED', 'REVERSED') THEN
    RETURN NULL;
  END IF;

  SELECT COUNT(*)
    INTO v_entry_count
    FROM "ledger_entries"
   WHERE "journal_id" = v_journal_id;

  IF v_entry_count < 2 THEN
    RAISE EXCEPTION 'Posted journal % must contain at least 2 ledger entries (found %)',
      v_journal_id, v_entry_count;
  END IF;

  SELECT
    "currency_code",
    SUM(CASE WHEN "direction" = 'DEBIT' THEN "amount_minor" ELSE 0 END) AS total_debits,
    SUM(CASE WHEN "direction" = 'CREDIT' THEN "amount_minor" ELSE 0 END) AS total_credits
  INTO v_unbalanced
  FROM "ledger_entries"
  WHERE "journal_id" = v_journal_id
  GROUP BY "currency_code"
  HAVING SUM(CASE WHEN "direction" = 'DEBIT' THEN "amount_minor" ELSE 0 END)
      <> SUM(CASE WHEN "direction" = 'CREDIT' THEN "amount_minor" ELSE 0 END)
  LIMIT 1;

  IF FOUND THEN
    RAISE EXCEPTION 'Unbalanced posted journal % for currency %: debits (%) <> credits (%)',
      v_journal_id, v_unbalanced."currency_code", v_unbalanced.total_debits, v_unbalanced.total_credits;
  END IF;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER trg_ledger_journals_balanced
  AFTER INSERT OR UPDATE OF "status" ON "ledger_journals"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION fn_enforce_balanced_journal();

CREATE CONSTRAINT TRIGGER trg_ledger_entries_balanced
  AFTER INSERT OR UPDATE OR DELETE ON "ledger_entries"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION fn_enforce_balanced_journal();

-- 6. Trigger: Account hold currency validation & state machine
CREATE OR REPLACE FUNCTION fn_enforce_account_hold_rules()
RETURNS TRIGGER AS $$
DECLARE
  v_account_currency CHAR(3);
BEGIN
  SELECT "currency_code"
    INTO v_account_currency
    FROM "financial_accounts"
   WHERE "id" = NEW."account_id";

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Hold references non-existent account %', NEW."account_id";
  END IF;

  IF NEW."currency_code" <> v_account_currency THEN
    RAISE EXCEPTION 'Hold currency (%) does not match account % currency (%)',
      NEW."currency_code", NEW."account_id", v_account_currency;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW."account_id" <> OLD."account_id"
       OR NEW."amount_minor" <> OLD."amount_minor"
       OR NEW."currency_code" <> OLD."currency_code" THEN
      RAISE EXCEPTION 'Hold amount, currency, and account are immutable (hold %)', OLD."id";
    END IF;

    IF OLD."status" IN ('CAPTURED', 'RELEASED', 'EXPIRED') AND NEW."status" <> OLD."status" THEN
      RAISE EXCEPTION 'Invalid hold state transition from terminal state % -> % (hold %)',
        OLD."status", NEW."status", OLD."id";
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_account_holds_rules
  BEFORE INSERT OR UPDATE ON "account_holds"
  FOR EACH ROW
  EXECUTE FUNCTION fn_enforce_account_hold_rules();

-- 7. Trigger: Settlement record currency validation & state machine
CREATE OR REPLACE FUNCTION fn_enforce_settlement_rules()
RETURNS TRIGGER AS $$
DECLARE
  v_account_currency CHAR(3);
BEGIN
  SELECT "currency_code"
    INTO v_account_currency
    FROM "financial_accounts"
   WHERE "id" = NEW."account_id";

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Settlement references non-existent account %', NEW."account_id";
  END IF;

  IF NEW."currency_code" <> v_account_currency THEN
    RAISE EXCEPTION 'Settlement currency (%) does not match account % currency (%)',
      NEW."currency_code", NEW."account_id", v_account_currency;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW."account_id" <> OLD."account_id"
       OR NEW."amount_minor" <> OLD."amount_minor"
       OR NEW."currency_code" <> OLD."currency_code" THEN
      RAISE EXCEPTION 'Settlement amount, currency, and account are immutable (settlement %)', OLD."id";
    END IF;

    IF OLD."status" = 'PENDING' AND NEW."status" NOT IN ('PENDING', 'SUBMITTED', 'FAILED') THEN
      RAISE EXCEPTION 'Invalid settlement transition: PENDING -> % (settlement %)', NEW."status", OLD."id";
    ELSIF OLD."status" = 'SUBMITTED' AND NEW."status" NOT IN ('SUBMITTED', 'SETTLED', 'FAILED') THEN
      RAISE EXCEPTION 'Invalid settlement transition: SUBMITTED -> % (settlement %)', NEW."status", OLD."id";
    ELSIF OLD."status" = 'SETTLED' AND NEW."status" NOT IN ('SETTLED', 'REVERSED') THEN
      RAISE EXCEPTION 'Invalid settlement transition: SETTLED -> % (settlement %)', NEW."status", OLD."id";
    ELSIF OLD."status" IN ('FAILED', 'REVERSED') AND NEW."status" <> OLD."status" THEN
      RAISE EXCEPTION 'Invalid settlement transition from terminal state % -> % (settlement %)',
        OLD."status", NEW."status", OLD."id";
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_settlement_records_rules
  BEFORE INSERT OR UPDATE ON "settlement_records"
  FOR EACH ROW
  EXECUTE FUNCTION fn_enforce_settlement_rules();

-- 8. Trigger: Audit events are append-only (immutable)
CREATE OR REPLACE FUNCTION fn_prevent_audit_event_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Audit events are append-only and cannot be updated or deleted (event %)', OLD."id";
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_audit_events_immutable
  BEFORE UPDATE OR DELETE ON "audit_events"
  FOR EACH ROW
  EXECUTE FUNCTION fn_prevent_audit_event_mutation();
