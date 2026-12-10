-- FinCore Milestone 4 Stage B: explicit terminal (dead-letter) marker for the
-- notification outbox.
--
-- Why this is genuinely necessary
-- ------------------------------
-- The `NotificationStatus` enum has no DEAD_LETTER value, and the Stage A trigger
-- treats `max_attempts` as an immutable identity field. Without a dedicated marker,
-- a permanently-failed row is indistinguishable from a row that is waiting to retry:
-- both are `FAILED`, and `attempt_count` may still be below `max_attempts`. The
-- worker would then re-claim and re-deliver it forever.
--
-- `dead_lettered_at` makes terminal failure explicit and auditable while preserving
-- PostgreSQL as the durable source of truth. It is additive only; no existing
-- column, enum, trigger or constraint is modified.
--
-- Invariant
-- ---------
--   * only `FAILED` rows may carry a dead-letter timestamp;
--   * a retry-scheduled `FAILED` row has `next_retry_at` and no marker;
--   * a terminal `FAILED` row has no `next_retry_at` and a marker.

ALTER TABLE "notification_outbox"
  ADD COLUMN "dead_lettered_at" TIMESTAMPTZ(6);

-- Supports the worker claim query, which ignores terminal rows.
CREATE INDEX "notification_outbox_retryable_idx"
  ON "notification_outbox" ("status", "next_retry_at")
  WHERE "dead_lettered_at" IS NULL;

ALTER TABLE "notification_outbox"
  ADD CONSTRAINT "notification_outbox_dead_letter_chk"
  CHECK (
    ("status" <> 'FAILED' AND "dead_lettered_at" IS NULL)
    OR (
      "status" = 'FAILED'
      AND (
        ("next_retry_at" IS NOT NULL AND "dead_lettered_at" IS NULL)
        OR ("next_retry_at" IS NULL AND "dead_lettered_at" IS NOT NULL)
      )
    )
  );
