-- FinCore Milestone 4 Stage A: forward-only hardening of payment, webhook and
-- notification-outbox invariants.
--
-- This migration intentionally does NOT modify the already-applied
-- 20261209174500_add_payments_webhooks_notifications migration.
--
-- It preserves all M1-M3 ledger triggers by only replacing the M4 payment
-- lifecycle function/trigger and adding triggers/checks on the M4 tables.

-- =============================================================================
-- 1. Payment insert/update invariants
-- =============================================================================

ALTER TABLE "payments"
  ADD CONSTRAINT "payments_provider_reference_not_blank_chk"
  CHECK ("provider_reference" IS NULL OR length(btrim("provider_reference")) > 0);

ALTER TABLE "payments"
  ADD CONSTRAINT "payments_failed_fields_chk"
  CHECK (
    ("status" = 'FAILED' AND "failed_at" IS NOT NULL)
    OR ("status" <> 'FAILED' AND "failed_at" IS NULL)
  );

ALTER TABLE "payments"
  ADD CONSTRAINT "payments_cancelled_fields_chk"
  CHECK (
    ("status" = 'CANCELLED' AND "cancelled_at" IS NOT NULL)
    OR ("status" <> 'CANCELLED' AND "cancelled_at" IS NULL)
  );

ALTER TABLE "payments"
  ADD CONSTRAINT "payments_succeeded_at_chk"
  CHECK (
    ("status" = 'SUCCEEDED' AND "succeeded_at" IS NOT NULL)
    OR ("status" <> 'SUCCEEDED' AND "succeeded_at" IS NULL)
  );

ALTER TABLE "payments"
  ADD CONSTRAINT "payments_journal_only_succeeded_chk"
  CHECK (
    ("status" = 'SUCCEEDED' AND "journal_id" IS NOT NULL)
    OR ("status" <> 'SUCCEEDED' AND "journal_id" IS NULL)
  );

-- Extend the existing M4 lifecycle function: validate INSERTs, protect identity
-- fields, allow provider_reference only to be set once, and require SUCCEEDED
-- payments to reference a real POSTED journal.
CREATE OR REPLACE FUNCTION fn_enforce_payment_lifecycle()
RETURNS TRIGGER AS $$
DECLARE
  target_currency CHAR(3);
  clearing_currency CHAR(3);
  clearing_type "AccountType";
  journal_status "JournalStatus";
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."status" = 'SUCCEEDED' THEN
      RAISE EXCEPTION 'Succeeded payment % cannot be deleted', OLD."id";
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW."reference_id" <> OLD."reference_id"
       OR NEW."initiated_by_user_id" <> OLD."initiated_by_user_id"
       OR NEW."provider_name" <> OLD."provider_name"
       OR NEW."idempotency_key_id" <> OLD."idempotency_key_id"
       OR NEW."account_id" <> OLD."account_id"
       OR NEW."clearing_account_id" <> OLD."clearing_account_id"
       OR NEW."amount_minor" <> OLD."amount_minor"
       OR NEW."currency_code" <> OLD."currency_code" THEN
      RAISE EXCEPTION 'Core financial fields of payment % are immutable', OLD."id";
    END IF;

    -- A provider reference may be assigned once (NULL -> value) but never changed.
    IF OLD."provider_reference" IS NOT NULL
       AND NEW."provider_reference" IS DISTINCT FROM OLD."provider_reference" THEN
      RAISE EXCEPTION 'provider_reference of payment % is immutable once set', OLD."id";
    END IF;

    -- A journal may be assigned once when the payment succeeds, but never replaced.
    IF OLD."journal_id" IS NOT NULL
       AND NEW."journal_id" IS DISTINCT FROM OLD."journal_id" THEN
      RAISE EXCEPTION 'journal_id of payment % is immutable once set', OLD."id";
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
  END IF;

  IF NEW."reference_id" IS NULL OR length(btrim(NEW."reference_id")) = 0 THEN
    RAISE EXCEPTION 'Payment reference_id must not be blank';
  END IF;
  IF NEW."amount_minor" <= 0 THEN
    RAISE EXCEPTION 'Payment amount_minor must be positive';
  END IF;
  IF NEW."account_id" = NEW."clearing_account_id" THEN
    RAISE EXCEPTION 'Payment target and clearing accounts must differ';
  END IF;

  -- Account/currency consistency is validated in the database, not only in the API.
  SELECT "currency_code" INTO target_currency
  FROM "financial_accounts"
  WHERE "id" = NEW."account_id";
  IF target_currency IS NULL THEN
    RAISE EXCEPTION 'Payment target account % does not exist', NEW."account_id";
  END IF;
  IF target_currency <> NEW."currency_code" THEN
    RAISE EXCEPTION 'Payment currency % does not match target account currency %',
      NEW."currency_code", target_currency;
  END IF;

  SELECT "currency_code", "account_type" INTO clearing_currency, clearing_type
  FROM "financial_accounts"
  WHERE "id" = NEW."clearing_account_id";
  IF clearing_currency IS NULL THEN
    RAISE EXCEPTION 'Payment clearing account % does not exist', NEW."clearing_account_id";
  END IF;
  IF clearing_currency <> NEW."currency_code" THEN
    RAISE EXCEPTION 'Payment currency % does not match clearing account currency %',
      NEW."currency_code", clearing_currency;
  END IF;
  IF clearing_type NOT IN ('SYSTEM_CLEARING', 'SYSTEM_TREASURY') THEN
    RAISE EXCEPTION 'Payment clearing account % must be a system clearing or treasury account',
      NEW."clearing_account_id";
  END IF;

  -- SUCCEEDED payments must point at a real POSTED journal; non-SUCCEEDED payments
  -- must not claim a journal or success timestamp.
  IF NEW."status" = 'SUCCEEDED' THEN
    IF NEW."succeeded_at" IS NULL OR NEW."journal_id" IS NULL THEN
      RAISE EXCEPTION 'Succeeded payment % requires succeeded_at and journal_id', NEW."id";
    END IF;

    SELECT "status" INTO journal_status
    FROM "ledger_journals"
    WHERE "id" = NEW."journal_id";
    IF NOT FOUND OR journal_status <> 'POSTED' THEN
      RAISE EXCEPTION 'Succeeded payment % must reference a POSTED ledger journal', NEW."id";
    END IF;
  ELSE
    IF NEW."journal_id" IS NOT NULL THEN
      RAISE EXCEPTION 'Non-succeeded payment % must not reference a journal', NEW."id";
    END IF;
    IF NEW."succeeded_at" IS NOT NULL THEN
      RAISE EXCEPTION 'Non-succeeded payment % must not have succeeded_at', NEW."id";
    END IF;
  END IF;

  IF NEW."status" = 'FAILED' THEN
    IF NEW."failed_at" IS NULL THEN
      RAISE EXCEPTION 'Failed payment % requires failed_at', NEW."id";
    END IF;
  ELSIF NEW."failed_at" IS NOT NULL THEN
    RAISE EXCEPTION 'Non-failed payment % must not have failed_at', NEW."id";
  END IF;

  IF NEW."status" = 'CANCELLED' THEN
    IF NEW."cancelled_at" IS NULL THEN
      RAISE EXCEPTION 'Cancelled payment % requires cancelled_at', NEW."id";
    END IF;
  ELSIF NEW."cancelled_at" IS NOT NULL THEN
    RAISE EXCEPTION 'Non-cancelled payment % must not have cancelled_at', NEW."id";
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_payments_lifecycle ON "payments";
CREATE TRIGGER trg_payments_lifecycle
  BEFORE INSERT OR UPDATE OR DELETE ON "payments"
  FOR EACH ROW
  EXECUTE FUNCTION fn_enforce_payment_lifecycle();

-- =============================================================================
-- 2. Webhook event snapshot integrity
-- =============================================================================

ALTER TABLE "webhook_events"
  ADD CONSTRAINT "webhook_events_payload_hash_length_chk"
  CHECK (length(btrim("payload_hash")) = 64);

ALTER TABLE "webhook_events"
  ADD CONSTRAINT "webhook_events_amount_positive_chk"
  CHECK ("amount_minor" IS NULL OR "amount_minor" > 0);

ALTER TABLE "webhook_events"
  ADD CONSTRAINT "webhook_events_attempt_count_chk"
  CHECK ("attempt_count" >= 0);

ALTER TABLE "webhook_events"
  ADD CONSTRAINT "webhook_events_processed_at_chk"
  CHECK ("processing_status" <> 'PROCESSED' OR "processed_at" IS NOT NULL);

CREATE OR REPLACE FUNCTION fn_enforce_webhook_event_integrity()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."processing_status" = 'PROCESSED' THEN
      RAISE EXCEPTION 'Processed webhook event % cannot be deleted', OLD."id";
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    -- The original signed payload snapshot is immutable. Retries may only update
    -- processing state/metadata, never the event identity or stored bytes.
    IF NEW."provider_name" <> OLD."provider_name"
       OR NEW."external_event_id" <> OLD."external_event_id"
       OR NEW."event_type" <> OLD."event_type"
       OR NEW."provider_reference" IS DISTINCT FROM OLD."provider_reference"
       OR NEW."amount_minor" IS DISTINCT FROM OLD."amount_minor"
       OR NEW."currency_code" IS DISTINCT FROM OLD."currency_code"
       OR NEW."event_timestamp" <> OLD."event_timestamp"
       OR NEW."payload_hash" <> OLD."payload_hash"
       OR NEW."payload" <> OLD."payload"
       OR NEW."created_at" <> OLD."created_at" THEN
      RAISE EXCEPTION 'Webhook event % snapshot fields are immutable', OLD."id";
    END IF;

    IF OLD."processing_status" IN ('PROCESSED', 'IGNORED')
       AND NEW."processing_status" <> OLD."processing_status" THEN
      RAISE EXCEPTION 'Webhook event % is terminal in status %', OLD."id", OLD."processing_status";
    END IF;

    IF NEW."processing_status" = 'PROCESSED' AND NEW."processed_at" IS NULL THEN
      RAISE EXCEPTION 'Processed webhook event % requires processed_at', NEW."id";
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_webhook_events_integrity
  BEFORE INSERT OR UPDATE OR DELETE ON "webhook_events"
  FOR EACH ROW
  EXECUTE FUNCTION fn_enforce_webhook_event_integrity();

-- =============================================================================
-- 3. Notification outbox state constraints
-- =============================================================================

ALTER TABLE "notification_outbox"
  ADD CONSTRAINT "notification_outbox_attempt_bounds_chk"
  CHECK ("attempt_count" >= 0 AND "attempt_count" <= "max_attempts");

ALTER TABLE "notification_outbox"
  ADD CONSTRAINT "notification_outbox_sent_at_chk"
  CHECK ("status" <> 'SENT' OR "sent_at" IS NOT NULL);

CREATE OR REPLACE FUNCTION fn_enforce_notification_outbox_integrity()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."status" = 'SENT' THEN
      RAISE EXCEPTION 'Sent notification % cannot be deleted', OLD."id";
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW."deduplication_key" <> OLD."deduplication_key"
       OR NEW."event_type" <> OLD."event_type"
       OR NEW."channel" <> OLD."channel"
       OR NEW."recipient_account_id" <> OLD."recipient_account_id"
       OR NEW."resource_type" <> OLD."resource_type"
       OR NEW."resource_id" <> OLD."resource_id"
       OR NEW."max_attempts" <> OLD."max_attempts"
       OR NEW."payload" <> OLD."payload"
       OR NEW."correlation_id" <> OLD."correlation_id"
       OR NEW."created_at" <> OLD."created_at" THEN
      RAISE EXCEPTION 'Notification outbox identity fields for % are immutable', OLD."id";
    END IF;

    IF OLD."status" = 'SENT' AND NEW."status" <> OLD."status" THEN
      RAISE EXCEPTION 'Sent notification % is terminal', OLD."id";
    END IF;
    IF OLD."status" = 'PENDING'
       AND NEW."status" NOT IN ('PENDING', 'SENT', 'FAILED') THEN
      RAISE EXCEPTION 'Invalid notification state transition: PENDING -> % (%)',
        NEW."status", OLD."id";
    END IF;
    IF OLD."status" = 'FAILED'
       AND NEW."status" NOT IN ('FAILED', 'SENT') THEN
      RAISE EXCEPTION 'Invalid notification state transition: FAILED -> % (%)',
        NEW."status", OLD."id";
    END IF;
  END IF;

  IF NEW."attempt_count" < 0 OR NEW."attempt_count" > NEW."max_attempts" THEN
    RAISE EXCEPTION 'Notification % attempt_count must be between 0 and max_attempts', NEW."id";
  END IF;
  IF NEW."status" = 'SENT' AND NEW."sent_at" IS NULL THEN
    RAISE EXCEPTION 'Sent notification % requires sent_at', NEW."id";
  END IF;
  IF NEW."status" <> 'SENT' AND NEW."sent_at" IS NOT NULL THEN
    RAISE EXCEPTION 'Non-sent notification % must not have sent_at', NEW."id";
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_notification_outbox_integrity
  BEFORE INSERT OR UPDATE OR DELETE ON "notification_outbox"
  FOR EACH ROW
  EXECUTE FUNCTION fn_enforce_notification_outbox_integrity();
