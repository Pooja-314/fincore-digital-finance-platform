-- FinCore Milestone 4 Stage C (C1): durable reconciliation runs and immutable
-- discrepancy snapshots.
--
-- Design notes
-- ------------
-- * A run moves RUNNING -> COMPLETED or FAILED exactly once; terminal rows are
--   immutable snapshots.
-- * Discrepancies are append-only and reference payments/webhooks/accounts/
--   journals by plain UUID. No foreign keys to those tables are created so the
--   historical evidence survives source-row retention. Only run_id is a FK.
-- * This migration is additive and does not modify any previously applied
--   financial table, trigger or constraint.

-- CreateEnum
CREATE TYPE "ReconciliationRunStatus" AS ENUM ('RUNNING', 'COMPLETED', 'FAILED');

-- CreateEnum
CREATE TYPE "ReconciliationTrigger" AS ENUM ('MANUAL', 'SCHEDULED');

-- CreateEnum
CREATE TYPE "ReconciliationSeverity" AS ENUM ('INFO', 'WARNING', 'CRITICAL');

-- CreateEnum
CREATE TYPE "ReconciliationIssueType" AS ENUM (
  'MISSING_LEDGER_POSTING',
  'AMOUNT_MISMATCH',
  'CURRENCY_MISMATCH',
  'DUPLICATE_PROVIDER_REFERENCE',
  'ORPHAN_PROVIDER_EVENT',
  'FAILED_OR_INCOMPLETE_PROCESSING',
  'STALE_WEBHOOK',
  'WEBHOOK_PAYMENT_LINK_MISMATCH',
  'MISSING_PROVIDER_EVENT',
  'JOURNAL_SHAPE_MISMATCH',
  'LEDGER_BALANCE_MISMATCH',
  'INCOMPLETE_TERMINAL_PAYMENT'
);

-- CreateTable
CREATE TABLE "reconciliation_runs" (
  "id" UUID NOT NULL,
  "status" "ReconciliationRunStatus" NOT NULL DEFAULT 'RUNNING',
  "trigger" "ReconciliationTrigger" NOT NULL,
  "requested_by_user_id" UUID,
  "correlation_id" VARCHAR(120) NOT NULL,
  "report_version" VARCHAR(32) NOT NULL,
  "as_of" TIMESTAMPTZ(6) NOT NULL,
  "started_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "completed_at" TIMESTAMPTZ(6),
  "total_payments_examined" INTEGER NOT NULL DEFAULT 0,
  "total_webhook_events_examined" INTEGER NOT NULL DEFAULT 0,
  "total_ledger_journals_examined" INTEGER NOT NULL DEFAULT 0,
  "matched_records" INTEGER NOT NULL DEFAULT 0,
  "discrepancy_count" INTEGER NOT NULL DEFAULT 0,
  "critical_count" INTEGER NOT NULL DEFAULT 0,
  "warning_count" INTEGER NOT NULL DEFAULT 0,
  "info_count" INTEGER NOT NULL DEFAULT 0,
  "truncated" BOOLEAN NOT NULL DEFAULT false,
  "dropped_discrepancy_count" INTEGER NOT NULL DEFAULT 0,
  "failure_reason" VARCHAR(500),
  "idempotency_key_hash" CHAR(64),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "reconciliation_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "reconciliation_discrepancies" (
  "id" UUID NOT NULL,
  "run_id" UUID NOT NULL,
  "type" "ReconciliationIssueType" NOT NULL,
  "severity" "ReconciliationSeverity" NOT NULL,
  "payment_id" UUID,
  "webhook_event_id" UUID,
  "account_id" UUID,
  "journal_id" UUID,
  "provider_reference" VARCHAR(160),
  "details" VARCHAR(1000) NOT NULL,
  "evidence" JSONB NOT NULL DEFAULT '{}',
  "fingerprint" CHAR(64) NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "reconciliation_discrepancies_pkey" PRIMARY KEY ("id")
);

-- Invariants: terminal runs are complete, counts are non-negative, and the
-- truncation marker must agree with the dropped count.
ALTER TABLE "reconciliation_runs"
  ADD CONSTRAINT "reconciliation_runs_terminal_completed_at_chk"
  CHECK (
    ("status" = 'RUNNING' AND "completed_at" IS NULL AND "failure_reason" IS NULL)
    OR
    ("status" = 'COMPLETED' AND "completed_at" IS NOT NULL AND "failure_reason" IS NULL)
    OR
    ("status" = 'FAILED' AND "completed_at" IS NOT NULL AND "failure_reason" IS NOT NULL)
  );

ALTER TABLE "reconciliation_runs"
  ADD CONSTRAINT "reconciliation_runs_counts_nonnegative_chk"
  CHECK (
    "total_payments_examined" >= 0
    AND "total_webhook_events_examined" >= 0
    AND "total_ledger_journals_examined" >= 0
    AND "matched_records" >= 0
    AND "discrepancy_count" >= 0
    AND "critical_count" >= 0
    AND "warning_count" >= 0
    AND "info_count" >= 0
    AND "dropped_discrepancy_count" >= 0
  );

ALTER TABLE "reconciliation_runs"
  ADD CONSTRAINT "reconciliation_runs_truncation_chk"
  CHECK (
    ("truncated" = true AND "dropped_discrepancy_count" > 0)
    OR
    ("truncated" = false AND "dropped_discrepancy_count" = 0)
  );

ALTER TABLE "reconciliation_discrepancies"
  ADD CONSTRAINT "reconciliation_discrepancies_details_chk"
  CHECK (length(btrim("details")) > 0);

ALTER TABLE "reconciliation_discrepancies"
  ADD CONSTRAINT "reconciliation_discrepancies_fingerprint_chk"
  CHECK (length(btrim("fingerprint")) = 64);

-- CreateIndex
CREATE UNIQUE INDEX "reconciliation_runs_idempotency_key_hash_key"
  ON "reconciliation_runs"("idempotency_key_hash");

-- CreateIndex
CREATE INDEX "reconciliation_runs_status_started_at_idx"
  ON "reconciliation_runs"("status", "started_at");

-- CreateIndex
CREATE INDEX "reconciliation_runs_trigger_started_at_idx"
  ON "reconciliation_runs"("trigger", "started_at");

-- CreateIndex
CREATE INDEX "reconciliation_runs_correlation_id_idx"
  ON "reconciliation_runs"("correlation_id");

-- CreateIndex
CREATE UNIQUE INDEX "reconciliation_discrepancies_run_id_fingerprint_key"
  ON "reconciliation_discrepancies"("run_id", "fingerprint");

-- CreateIndex
CREATE INDEX "reconciliation_discrepancies_run_id_severity_type_idx"
  ON "reconciliation_discrepancies"("run_id", "severity", "type");

-- CreateIndex
CREATE INDEX "reconciliation_discrepancies_run_id_created_at_id_idx"
  ON "reconciliation_discrepancies"("run_id", "created_at", "id");

-- CreateIndex
CREATE INDEX "reconciliation_discrepancies_payment_id_idx"
  ON "reconciliation_discrepancies"("payment_id");

-- CreateIndex
CREATE INDEX "reconciliation_discrepancies_provider_reference_idx"
  ON "reconciliation_discrepancies"("provider_reference");

-- AddForeignKey (the only FK: historical source references are plain UUIDs)
ALTER TABLE "reconciliation_discrepancies"
  ADD CONSTRAINT "reconciliation_discrepancies_run_id_fkey"
  FOREIGN KEY ("run_id") REFERENCES "reconciliation_runs"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

-- =============================================================================
-- Immutability guards
-- =============================================================================

CREATE OR REPLACE FUNCTION fn_reconciliation_run_immutability()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."status" <> 'RUNNING' THEN
      RAISE EXCEPTION 'Completed reconciliation run % is immutable and cannot be deleted', OLD."id";
    END IF;
    RETURN OLD;
  END IF;

  IF OLD."status" <> 'RUNNING' THEN
    RAISE EXCEPTION 'Completed reconciliation run % is immutable', OLD."id";
  END IF;

  IF NEW."id" <> OLD."id"
     OR NEW."trigger" <> OLD."trigger"
     OR NEW."requested_by_user_id" IS DISTINCT FROM OLD."requested_by_user_id"
     OR NEW."correlation_id" <> OLD."correlation_id"
     OR NEW."report_version" <> OLD."report_version"
     OR NEW."started_at" <> OLD."started_at"
     OR NEW."created_at" <> OLD."created_at"
     OR NEW."idempotency_key_hash" IS DISTINCT FROM OLD."idempotency_key_hash" THEN
    RAISE EXCEPTION 'Reconciliation run identity fields for % are immutable', OLD."id";
  END IF;

  IF NEW."status" = OLD."status" AND NEW."completed_at" IS NOT NULL THEN
    RAISE EXCEPTION 'Running reconciliation run % cannot set completed_at before completion', OLD."id";
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_reconciliation_runs_immutability
  BEFORE UPDATE OR DELETE ON "reconciliation_runs"
  FOR EACH ROW
  EXECUTE FUNCTION fn_reconciliation_run_immutability();

CREATE OR REPLACE FUNCTION fn_reconciliation_discrepancy_immutability()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Reconciliation discrepancy % is an immutable snapshot and cannot be modified',
    OLD."id";
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_reconciliation_discrepancies_immutability
  BEFORE UPDATE OR DELETE ON "reconciliation_discrepancies"
  FOR EACH ROW
  EXECUTE FUNCTION fn_reconciliation_discrepancy_immutability();
