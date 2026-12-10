-- FinCore Milestone 4 Stage B: additive notification-worker lease support.
--
-- PostgreSQL remains the durable source of truth. The worker uses these columns to
-- atomically lease a row while delivering it. A crashed worker leaves the lease in
-- place; once `locked_until` passes, the row becomes eligible for another worker.
-- No enum changes are required, and the existing notification_outbox triggers are
-- intentionally left untouched.

ALTER TABLE "notification_outbox"
  ADD COLUMN "locked_until" TIMESTAMPTZ(6),
  ADD COLUMN "processing_started_at" TIMESTAMPTZ(6);

-- Supports the worker claim query: status + retry eligibility + lease expiry.
CREATE INDEX "notification_outbox_claim_idx"
  ON "notification_outbox" ("status", "next_retry_at", "locked_until");

-- A row is either locked (both timestamps set) or unlocked (both NULL).
ALTER TABLE "notification_outbox"
  ADD CONSTRAINT "notification_outbox_lock_consistency_chk"
  CHECK (
    ("locked_until" IS NULL AND "processing_started_at" IS NULL)
    OR ("locked_until" IS NOT NULL AND "processing_started_at" IS NOT NULL)
  );
