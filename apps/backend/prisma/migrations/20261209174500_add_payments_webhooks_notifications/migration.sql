-- FinCore Milestone 4: Payment Integrations, Webhooks & Notification Outbox (Assessment 08)
-- Forward-only additive migration preserving all six M1-M3 migrations untouched.

-- CreateEnum
CREATE TYPE "PaymentStatus" AS ENUM ('CREATED', 'PENDING', 'PROCESSING', 'SUCCEEDED', 'FAILED', 'CANCELLED');
CREATE TYPE "WebhookProcessingStatus" AS ENUM ('RECEIVED', 'PROCESSED', 'FAILED', 'IGNORED');
CREATE TYPE "NotificationChannel" AS ENUM ('EMAIL', 'SMS');
CREATE TYPE "NotificationStatus" AS ENUM ('PENDING', 'SENT', 'FAILED');
CREATE TYPE "NotificationEventType" AS ENUM ('PAYMENT_INITIATED', 'PAYMENT_SUCCEEDED', 'PAYMENT_FAILED', 'PAYMENT_REVERSED');

-- CreateTable: payments
CREATE TABLE "payments" (
    "id" UUID NOT NULL,
    "reference_id" VARCHAR(120) NOT NULL,
    "idempotency_key_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "clearing_account_id" UUID NOT NULL,
    "initiated_by_user_id" UUID NOT NULL,
    "provider_name" VARCHAR(80) NOT NULL,
    "provider_reference" VARCHAR(160),
    "amount_minor" BIGINT NOT NULL,
    "currency_code" CHAR(3) NOT NULL,
    "status" "PaymentStatus" NOT NULL DEFAULT 'CREATED',
    "journal_id" UUID,
    "failure_reason" VARCHAR(500),
    "description" VARCHAR(500) NOT NULL,
    "correlation_id" VARCHAR(120) NOT NULL,
    "succeeded_at" TIMESTAMPTZ(6),
    "failed_at" TIMESTAMPTZ(6),
    "cancelled_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "payments_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "payments_amount_positive_chk" CHECK ("amount_minor" > 0),
    CONSTRAINT "payments_distinct_accounts_chk" CHECK ("account_id" <> "clearing_account_id"),
    CONSTRAINT "payments_succeeded_fields_chk" CHECK (
      ("status" = 'SUCCEEDED' AND "succeeded_at" IS NOT NULL)
      OR ("status" <> 'SUCCEEDED')
    )
);

-- CreateTable: webhook_events
CREATE TABLE "webhook_events" (
    "id" UUID NOT NULL,
    "provider_name" VARCHAR(80) NOT NULL,
    "external_event_id" VARCHAR(160) NOT NULL,
    "event_type" VARCHAR(80) NOT NULL,
    "payment_id" UUID,
    "provider_reference" VARCHAR(160),
    "amount_minor" BIGINT,
    "currency_code" CHAR(3),
    "event_timestamp" TIMESTAMPTZ(6) NOT NULL,
    "payload_hash" CHAR(64) NOT NULL,
    "payload" JSONB NOT NULL,
    "processing_status" "WebhookProcessingStatus" NOT NULL DEFAULT 'RECEIVED',
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "last_error" VARCHAR(500),
    "processed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable: notification_outbox
CREATE TABLE "notification_outbox" (
    "id" UUID NOT NULL,
    "deduplication_key" VARCHAR(180) NOT NULL,
    "event_type" "NotificationEventType" NOT NULL,
    "channel" "NotificationChannel" NOT NULL,
    "recipient_account_id" UUID NOT NULL,
    "resource_type" VARCHAR(80) NOT NULL,
    "resource_id" VARCHAR(120) NOT NULL,
    "status" "NotificationStatus" NOT NULL DEFAULT 'PENDING',
    "delivery_mode" VARCHAR(32) NOT NULL DEFAULT 'MOCK',
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL DEFAULT 3,
    "last_error" VARCHAR(500),
    "next_retry_at" TIMESTAMPTZ(6),
    "sent_at" TIMESTAMPTZ(6),
    "payload" JSONB NOT NULL DEFAULT '{}',
    "correlation_id" VARCHAR(120) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "notification_outbox_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "notification_outbox_max_attempts_chk" CHECK ("max_attempts" > 0 AND "attempt_count" >= 0)
);

-- Indexes & Uniqueness Constraints
CREATE UNIQUE INDEX "payments_reference_id_key" ON "payments"("reference_id");
CREATE UNIQUE INDEX "payments_idempotency_key_id_key" ON "payments"("idempotency_key_id");
CREATE UNIQUE INDEX "payments_journal_id_key" ON "payments"("journal_id");
CREATE UNIQUE INDEX "payments_provider_name_provider_reference_key" ON "payments"("provider_name", "provider_reference");
CREATE INDEX "payments_account_id_created_at_idx" ON "payments"("account_id", "created_at");
CREATE INDEX "payments_status_created_at_idx" ON "payments"("status", "created_at");

CREATE UNIQUE INDEX "webhook_events_provider_name_external_event_id_key" ON "webhook_events"("provider_name", "external_event_id");
CREATE INDEX "webhook_events_provider_name_provider_reference_idx" ON "webhook_events"("provider_name", "provider_reference");
CREATE INDEX "webhook_events_processing_status_created_at_idx" ON "webhook_events"("processing_status", "created_at");

CREATE UNIQUE INDEX "notification_outbox_deduplication_key_key" ON "notification_outbox"("deduplication_key");
CREATE INDEX "notification_outbox_status_next_retry_at_idx" ON "notification_outbox"("status", "next_retry_at");
CREATE INDEX "notification_outbox_resource_type_resource_id_idx" ON "notification_outbox"("resource_type", "resource_id");

-- Foreign Keys
ALTER TABLE "payments" ADD CONSTRAINT "payments_idempotency_key_id_fkey" FOREIGN KEY ("idempotency_key_id") REFERENCES "idempotency_keys"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "payments" ADD CONSTRAINT "payments_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "payments" ADD CONSTRAINT "payments_clearing_account_id_fkey" FOREIGN KEY ("clearing_account_id") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "payments" ADD CONSTRAINT "payments_initiated_by_user_id_fkey" FOREIGN KEY ("initiated_by_user_id") REFERENCES "auth_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "payments" ADD CONSTRAINT "payments_currency_code_fkey" FOREIGN KEY ("currency_code") REFERENCES "currencies"("code") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "payments" ADD CONSTRAINT "payments_journal_id_fkey" FOREIGN KEY ("journal_id") REFERENCES "ledger_journals"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "webhook_events" ADD CONSTRAINT "webhook_events_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "notification_outbox" ADD CONSTRAINT "notification_outbox_recipient_account_id_fkey" FOREIGN KEY ("recipient_account_id") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Trigger: Enforce valid payment lifecycle state transitions & core field immutability
CREATE OR REPLACE FUNCTION fn_enforce_payment_lifecycle()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."status" = 'SUCCEEDED' THEN
      RAISE EXCEPTION 'Succeeded payment % cannot be deleted', OLD."id";
    END IF;
    RETURN OLD;
  END IF;

  IF NEW."account_id" <> OLD."account_id"
     OR NEW."clearing_account_id" <> OLD."clearing_account_id"
     OR NEW."amount_minor" <> OLD."amount_minor"
     OR NEW."currency_code" <> OLD."currency_code"
     OR NEW."provider_name" <> OLD."provider_name"
     OR NEW."idempotency_key_id" <> OLD."idempotency_key_id" THEN
    RAISE EXCEPTION 'Core financial fields of payment % are immutable', OLD."id";
  END IF;

  IF OLD."status" = 'CREATED' AND NEW."status" NOT IN ('CREATED', 'PENDING', 'PROCESSING', 'FAILED', 'CANCELLED') THEN
    RAISE EXCEPTION 'Invalid payment state transition: CREATED -> % (payment %)', NEW."status", OLD."id";
  ELSIF OLD."status" = 'PENDING' AND NEW."status" NOT IN ('PENDING', 'PROCESSING', 'SUCCEEDED', 'FAILED', 'CANCELLED') THEN
    RAISE EXCEPTION 'Invalid payment state transition: PENDING -> % (payment %)', NEW."status", OLD."id";
  ELSIF OLD."status" = 'PROCESSING' AND NEW."status" NOT IN ('PROCESSING', 'SUCCEEDED', 'FAILED', 'CANCELLED') THEN
    RAISE EXCEPTION 'Invalid payment state transition: PROCESSING -> % (payment %)', NEW."status", OLD."id";
  ELSIF OLD."status" IN ('SUCCEEDED', 'FAILED', 'CANCELLED') AND NEW."status" <> OLD."status" THEN
    RAISE EXCEPTION 'Invalid payment state transition from terminal state % -> % (payment %)',
      OLD."status", NEW."status", OLD."id";
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_payments_lifecycle
  BEFORE UPDATE OR DELETE ON "payments"
  FOR EACH ROW
  EXECUTE FUNCTION fn_enforce_payment_lifecycle();
