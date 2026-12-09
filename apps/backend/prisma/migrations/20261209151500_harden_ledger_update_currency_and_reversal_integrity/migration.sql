-- FinCore Milestone 1 Targeted Database-Integrity Remediation (Pass 2)
-- Forward-only migration addressing:
--   Issue 1: Validate ledger_entries on UPDATE (account existence, non-CLOSED status,
--            currency match, DRAFT source & destination journal) with FOR SHARE locking.
--   Issue 2: Protect financial_accounts.currency_code from changes after any ledger
--            entry has been recorded against the account (concurrency-safe via FOR SHARE).
--   Issue 3: Enforce reversal lifecycle integrity (POSTED -> REVERSED requires an existing
--            POSTED reversal journal; REVERSAL journal cannot be posted unless original
--            journal is POSTED).

-- =============================================================================
-- Issue 1: Concurrency-safe validation for ledger_entries INSERT and UPDATE
-- =============================================================================

CREATE OR REPLACE FUNCTION fn_validate_ledger_entry_insert()
RETURNS TRIGGER AS $$
DECLARE
  v_account_currency CHAR(3);
  v_account_status "AccountStatus";
  v_journal_status "JournalStatus";
  v_old_journal_status "JournalStatus";
BEGIN
  -- Acquire FOR SHARE on the referenced account so a concurrent UPDATE to
  -- currency_code or status='CLOSED' cannot race with this entry write.
  SELECT "currency_code", "status"
    INTO v_account_currency, v_account_status
    FROM "financial_accounts"
   WHERE "id" = NEW."account_id"
   FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Ledger entry references non-existent account %', NEW."account_id";
  END IF;

  IF v_account_status = 'CLOSED' THEN
    RAISE EXCEPTION 'Cannot write ledger entry to CLOSED account %', NEW."account_id";
  END IF;

  IF NEW."currency_code" <> v_account_currency THEN
    RAISE EXCEPTION 'Ledger entry currency (%) does not match account % currency (%)',
      NEW."currency_code", NEW."account_id", v_account_currency;
  END IF;

  -- On UPDATE moving an entry across journals, lock and verify the source journal is DRAFT.
  IF TG_OP = 'UPDATE' AND OLD."journal_id" <> NEW."journal_id" THEN
    SELECT "status"
      INTO v_old_journal_status
      FROM "ledger_journals"
     WHERE "id" = OLD."journal_id"
     FOR SHARE;

    IF NOT FOUND OR v_old_journal_status <> 'DRAFT' THEN
      RAISE EXCEPTION 'Cannot move ledger entry out of % journal %; source journal must be DRAFT',
        v_old_journal_status, OLD."journal_id";
    END IF;
  END IF;

  -- Acquire FOR SHARE on the destination journal so it cannot transition out of DRAFT
  -- concurrently while this entry is being inserted or updated.
  SELECT "status"
    INTO v_journal_status
    FROM "ledger_journals"
   WHERE "id" = NEW."journal_id"
   FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Ledger entry references non-existent journal %', NEW."journal_id";
  END IF;

  IF v_journal_status <> 'DRAFT' THEN
    RAISE EXCEPTION 'Cannot % ledger entry into % journal %; entries may only be inserted or updated while journal is DRAFT',
      LOWER(TG_OP), v_journal_status, NEW."journal_id";
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Harden immutability trigger with FOR SHARE on OLD.journal_id
CREATE OR REPLACE FUNCTION fn_prevent_posted_ledger_entry_mutation()
RETURNS TRIGGER AS $$
DECLARE
  v_journal_status "JournalStatus";
BEGIN
  SELECT "status"
    INTO v_journal_status
    FROM "ledger_journals"
   WHERE "id" = OLD."journal_id"
   FOR SHARE;

  IF v_journal_status IN ('POSTED', 'REVERSED') THEN
    RAISE EXCEPTION 'Posted ledger entries are immutable and cannot be updated or deleted (journal %)', OLD."journal_id";
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Attach validation trigger to UPDATE as well as existing INSERT trigger
-- (Alphabetically fires after trg_ledger_entries_immutable on UPDATE)
CREATE TRIGGER trg_ledger_entries_validate_update
  BEFORE UPDATE ON "ledger_entries"
  FOR EACH ROW
  EXECUTE FUNCTION fn_validate_ledger_entry_insert();

-- =============================================================================
-- Issue 2: Protect financial_accounts.currency_code after ledger activity
-- =============================================================================

CREATE OR REPLACE FUNCTION fn_protect_account_currency_change()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW."currency_code" IS DISTINCT FROM OLD."currency_code" THEN
    -- The UPDATE statement already holds an exclusive row lock on financial_accounts.id,
    -- which serializes against FOR SHARE locks acquired in fn_validate_ledger_entry_insert().
    IF EXISTS (
      SELECT 1
        FROM "ledger_entries"
       WHERE "account_id" = OLD."id"
       LIMIT 1
    ) THEN
      RAISE EXCEPTION 'Cannot change currency of account % from % to % after ledger entries have been recorded',
        OLD."id", OLD."currency_code", NEW."currency_code";
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_financial_accounts_protect_currency
  BEFORE UPDATE OF "currency_code" ON "financial_accounts"
  FOR EACH ROW
  EXECUTE FUNCTION fn_protect_account_currency_change();

-- =============================================================================
-- Issue 3: Enforce reversal lifecycle integrity on ledger_journals
-- =============================================================================

CREATE OR REPLACE FUNCTION fn_enforce_journal_lifecycle()
RETURNS TRIGGER AS $$
DECLARE
  v_orig_status "JournalStatus";
  v_has_posted_reversal BOOLEAN;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."status" IN ('POSTED', 'REVERSED') THEN
      RAISE EXCEPTION 'Posted or reversed ledger journal % cannot be deleted', OLD."id";
    END IF;
    RETURN OLD;
  END IF;

  -- Enforce that a REVERSAL journal can only be posted if its original journal is POSTED.
  IF (TG_OP = 'INSERT' AND NEW."journal_type" = 'REVERSAL' AND NEW."status" = 'POSTED')
     OR (TG_OP = 'UPDATE' AND OLD."status" = 'DRAFT' AND NEW."status" = 'POSTED' AND NEW."journal_type" = 'REVERSAL') THEN
    SELECT "status"
      INTO v_orig_status
      FROM "ledger_journals"
     WHERE "id" = NEW."reversal_of_journal_id"
     FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Cannot post reversal journal %: original journal % does not exist',
        NEW."id", NEW."reversal_of_journal_id";
    END IF;

    IF v_orig_status <> 'POSTED' THEN
      RAISE EXCEPTION 'Cannot post reversal journal %: original journal % has status % (expected POSTED)',
        NEW."id", NEW."reversal_of_journal_id", v_orig_status;
    END IF;
  END IF;

  IF TG_OP = 'INSERT' THEN
    RETURN NEW;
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

    -- Enforce that POSTED -> REVERSED is only allowed when a corresponding POSTED reversal journal exists.
    IF NEW."status" = 'REVERSED' THEN
      SELECT TRUE
        INTO v_has_posted_reversal
        FROM "ledger_journals"
       WHERE "reversal_of_journal_id" = OLD."id"
         AND "journal_type" = 'REVERSAL'
         AND "status" = 'POSTED'
       FOR SHARE;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'Cannot transition journal % from POSTED to REVERSED without an existing POSTED reversal journal',
          OLD."id";
      END IF;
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

-- Recreate lifecycle trigger to also validate BEFORE INSERT (for direct POSTED reversal inserts)
DROP TRIGGER IF EXISTS trg_ledger_journals_lifecycle ON "ledger_journals";

CREATE TRIGGER trg_ledger_journals_lifecycle
  BEFORE INSERT OR UPDATE OR DELETE ON "ledger_journals"
  FOR EACH ROW
  EXECUTE FUNCTION fn_enforce_journal_lifecycle();
