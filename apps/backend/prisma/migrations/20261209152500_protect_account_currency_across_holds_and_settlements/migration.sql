-- FinCore Milestone 1 Final Database-Integrity Remediation
-- Forward-only migration closing the account-currency / holds & settlements gap:
--   1. Extends fn_protect_account_currency_change() to block currency_code changes
--      whenever ANY record exists in ledger_entries, account_holds, or settlement_records
--      (preserving historical financial references even for terminal/failed statuses).
--   2. Adds FOR SHARE row locking on financial_accounts in fn_enforce_account_hold_rules()
--      and fn_enforce_settlement_rules() so concurrent hold/settlement creation serializes
--      safely against account currency updates without deadlock risk.

CREATE OR REPLACE FUNCTION fn_protect_account_currency_change()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW."currency_code" IS DISTINCT FROM OLD."currency_code" THEN
    -- The UPDATE statement already holds an exclusive row lock on financial_accounts.id,
    -- serializing against FOR SHARE locks acquired in fn_validate_ledger_entry_insert(),
    -- fn_enforce_account_hold_rules(), and fn_enforce_settlement_rules().
    IF EXISTS (
      SELECT 1
        FROM "ledger_entries"
       WHERE "account_id" = OLD."id"
       LIMIT 1
    ) THEN
      RAISE EXCEPTION 'Cannot change currency of account % from % to % after ledger entries have been recorded',
        OLD."id", OLD."currency_code", NEW."currency_code";
    END IF;

    IF EXISTS (
      SELECT 1
        FROM "account_holds"
       WHERE "account_id" = OLD."id"
       LIMIT 1
    ) THEN
      RAISE EXCEPTION 'Cannot change currency of account % from % to % while historical or active account holds exist',
        OLD."id", OLD."currency_code", NEW."currency_code";
    END IF;

    IF EXISTS (
      SELECT 1
        FROM "settlement_records"
       WHERE "account_id" = OLD."id"
       LIMIT 1
    ) THEN
      RAISE EXCEPTION 'Cannot change currency of account % from % to % while historical or active settlement records exist',
        OLD."id", OLD."currency_code", NEW."currency_code";
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION fn_enforce_account_hold_rules()
RETURNS TRIGGER AS $$
DECLARE
  v_account_currency CHAR(3);
BEGIN
  -- Acquire FOR SHARE on the referenced account so a concurrent UPDATE to currency_code
  -- cannot commit before this hold is validated and visible.
  SELECT "currency_code"
    INTO v_account_currency
    FROM "financial_accounts"
   WHERE "id" = NEW."account_id"
   FOR SHARE;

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

CREATE OR REPLACE FUNCTION fn_enforce_settlement_rules()
RETURNS TRIGGER AS $$
DECLARE
  v_account_currency CHAR(3);
BEGIN
  -- Acquire FOR SHARE on the referenced account so a concurrent UPDATE to currency_code
  -- cannot commit before this settlement record is validated and visible.
  SELECT "currency_code"
    INTO v_account_currency
    FROM "financial_accounts"
   WHERE "id" = NEW."account_id"
   FOR SHARE;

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
