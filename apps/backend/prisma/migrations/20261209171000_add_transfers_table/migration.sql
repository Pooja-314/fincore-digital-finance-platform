-- FinCore Milestone 3: Transfer Consistency Engine (Assessment 07)
-- Forward-only additive migration adding the transfers table, CHECK constraints,
-- and state-transition enforcement trigger without modifying any prior migrations.

-- CreateEnum
CREATE TYPE "TransferStatus" AS ENUM ('PENDING', 'COMPLETED', 'FAILED', 'REVERSED');

-- CreateTable
CREATE TABLE "transfers" (
    "id" UUID NOT NULL,
    "reference_id" VARCHAR(120) NOT NULL,
    "idempotency_key_id" UUID NOT NULL,
    "source_account_id" UUID NOT NULL,
    "destination_account_id" UUID NOT NULL,
    "amount_minor" BIGINT NOT NULL,
    "currency_code" CHAR(3) NOT NULL,
    "status" "TransferStatus" NOT NULL DEFAULT 'PENDING',
    "journal_id" UUID NOT NULL,
    "reversal_journal_id" UUID,
    "initiated_by_user_id" UUID NOT NULL,
    "description" VARCHAR(500) NOT NULL,
    "correlation_id" VARCHAR(120) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "transfers_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "transfers_amount_positive_chk" CHECK ("amount_minor" > 0),
    CONSTRAINT "transfers_distinct_accounts_chk" CHECK ("source_account_id" <> "destination_account_id"),
    CONSTRAINT "transfers_reversal_journal_chk" CHECK (
      ("status" = 'REVERSED' AND "reversal_journal_id" IS NOT NULL)
      OR ("status" <> 'REVERSED' AND "reversal_journal_id" IS NULL)
    )
);

-- CreateIndex
CREATE UNIQUE INDEX "transfers_reference_id_key" ON "transfers"("reference_id");
CREATE UNIQUE INDEX "transfers_idempotency_key_id_key" ON "transfers"("idempotency_key_id");
CREATE UNIQUE INDEX "transfers_journal_id_key" ON "transfers"("journal_id");
CREATE UNIQUE INDEX "transfers_reversal_journal_id_key" ON "transfers"("reversal_journal_id");
CREATE INDEX "transfers_source_account_id_created_at_idx" ON "transfers"("source_account_id", "created_at");
CREATE INDEX "transfers_destination_account_id_created_at_idx" ON "transfers"("destination_account_id", "created_at");
CREATE INDEX "transfers_status_created_at_idx" ON "transfers"("status", "created_at");

-- AddForeignKey
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_idempotency_key_id_fkey" FOREIGN KEY ("idempotency_key_id") REFERENCES "idempotency_keys"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_source_account_id_fkey" FOREIGN KEY ("source_account_id") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_destination_account_id_fkey" FOREIGN KEY ("destination_account_id") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_currency_code_fkey" FOREIGN KEY ("currency_code") REFERENCES "currencies"("code") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_journal_id_fkey" FOREIGN KEY ("journal_id") REFERENCES "ledger_journals"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_reversal_journal_id_fkey" FOREIGN KEY ("reversal_journal_id") REFERENCES "ledger_journals"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_initiated_by_user_id_fkey" FOREIGN KEY ("initiated_by_user_id") REFERENCES "auth_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Trigger: Enforce valid transfer state transitions & immutability of core financial fields
CREATE OR REPLACE FUNCTION fn_enforce_transfer_lifecycle()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."status" IN ('COMPLETED', 'REVERSED') THEN
      RAISE EXCEPTION 'Completed or reversed transfer % cannot be deleted', OLD."id";
    END IF;
    RETURN OLD;
  END IF;

  IF NEW."source_account_id" <> OLD."source_account_id"
     OR NEW."destination_account_id" <> OLD."destination_account_id"
     OR NEW."amount_minor" <> OLD."amount_minor"
     OR NEW."currency_code" <> OLD."currency_code"
     OR NEW."journal_id" <> OLD."journal_id"
     OR NEW."idempotency_key_id" <> OLD."idempotency_key_id" THEN
    RAISE EXCEPTION 'Core financial fields of transfer % are immutable', OLD."id";
  END IF;

  IF OLD."status" = 'PENDING' AND NEW."status" NOT IN ('PENDING', 'COMPLETED', 'FAILED') THEN
    RAISE EXCEPTION 'Invalid transfer state transition: PENDING -> % (transfer %)', NEW."status", OLD."id";
  ELSIF OLD."status" = 'COMPLETED' AND NEW."status" NOT IN ('COMPLETED', 'REVERSED') THEN
    RAISE EXCEPTION 'Invalid transfer state transition: COMPLETED -> % (transfer %)', NEW."status", OLD."id";
  ELSIF OLD."status" IN ('FAILED', 'REVERSED') AND NEW."status" <> OLD."status" THEN
    RAISE EXCEPTION 'Invalid transfer state transition from terminal state % -> % (transfer %)',
      OLD."status", NEW."status", OLD."id";
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_transfers_lifecycle
  BEFORE UPDATE OR DELETE ON "transfers"
  FOR EACH ROW
  EXECUTE FUNCTION fn_enforce_transfer_lifecycle();
