-- FinCore Milestone 4 Stage C (C1) remediation: prevent appending discrepancies
-- to a reconciliation run after it has become terminal.
--
-- The existing immutability trigger protects UPDATE/DELETE of discrepancy rows,
-- but without an INSERT guard a completed or failed run could still receive new
-- findings. This additive migration adds a BEFORE INSERT trigger that locks the
-- referenced run row and verifies it is still RUNNING.
--
-- Locking notes:
-- * The trigger takes a FOR SHARE row lock on the run. A concurrent completion
--   transaction must UPDATE that row (a stronger row lock), so it waits until the
--   insert transaction finishes.
-- * If completion commits first, the waiting insert observes the committed
--   COMPLETED status and is rejected.
-- * The normal service flow inserts discrepancies and completes the run in one
--   transaction, so the same transaction may upgrade its own SHARE lock to UPDATE.
--
-- This migration only adds a function and trigger. It does not modify any
-- previously applied migration, table, constraint or financial workflow.

CREATE OR REPLACE FUNCTION fn_reconciliation_discrepancy_insert_guard()
RETURNS TRIGGER AS $$
DECLARE
  run_status "ReconciliationRunStatus";
BEGIN
  SELECT "status"
    INTO run_status
    FROM "reconciliation_runs"
   WHERE "id" = NEW."run_id"
     FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Reconciliation run % does not exist', NEW."run_id"
      USING ERRCODE = '23503';
  END IF;

  IF run_status <> 'RUNNING' THEN
    RAISE EXCEPTION 'Cannot append discrepancy to reconciliation run % in status %',
      NEW."run_id", run_status
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_reconciliation_discrepancies_insert_guard
  BEFORE INSERT ON "reconciliation_discrepancies"
  FOR EACH ROW
  EXECUTE FUNCTION fn_reconciliation_discrepancy_insert_guard();
