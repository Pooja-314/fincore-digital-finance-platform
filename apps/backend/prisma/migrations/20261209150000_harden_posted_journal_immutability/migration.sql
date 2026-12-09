-- FinCore Milestone 1 Targeted Remediation
-- Hardens posted-journal immutability so entries can ONLY be inserted while the parent
-- journal is in DRAFT status. Once transitioned to POSTED (or VOIDED / REVERSED),
-- all subsequent INSERT, UPDATE, and DELETE operations on ledger_entries are rejected
-- at the PostgreSQL database layer, including via direct SQL.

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

  IF v_journal_status <> 'DRAFT' THEN
    RAISE EXCEPTION 'Cannot insert ledger entry into % journal %; entries may only be inserted while journal is DRAFT',
      v_journal_status, NEW."journal_id";
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
