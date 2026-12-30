-- What the API needs from the database. Design: docs/lld/api-skeleton.md, section 4.
BEGIN;

-- The API reports itself ready only when its own migration is applied. It cannot read `logs`, which holds
-- error text.
GRANT SELECT (migration_name, finished_at, rolled_back_at) ON _prisma_migrations TO ledgercore_api;

-- A posting to a closed or frozen account is a normal refusal, so it gets our own SQLSTATE. 23514 also
-- means a bug in the posting code. Only that ERRCODE differs from the baseline. Replacing a function
-- keeps its owner and its missing EXECUTE grant, but not SECURITY DEFINER or search_path: they must be
-- repeated here.
CREATE OR REPLACE FUNCTION apply_entry_to_balance() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  la      public.ledger_accounts%ROWTYPE;
  st      public.account_status;
  tx_type public.ledger_tx_type;
  delta   BIGINT;
BEGIN
  SELECT * INTO STRICT la FROM public.ledger_accounts WHERE id = NEW.ledger_account_id;
  IF la.account_id IS NULL THEN
    RETURN NEW;               -- system accounts have no projection row (avoids a hot row)
  END IF;
  SELECT status INTO STRICT st FROM public.accounts WHERE id = la.account_id FOR SHARE;
  SELECT type INTO STRICT tx_type FROM public.ledger_transactions WHERE id = NEW.ledger_transaction_id;
  IF st = 'CLOSED' OR (st = 'FROZEN' AND tx_type <> 'REVERSAL') THEN
    RAISE EXCEPTION 'account % is %', la.account_id, st USING ERRCODE = 'LC001';
  END IF;
  delta := CASE WHEN NEW.direction = la.normal_balance THEN NEW.amount_minor ELSE -NEW.amount_minor END;
  UPDATE public.account_balances
     SET balance_minor = balance_minor + delta, version = version + 1, updated_at = now()
   WHERE account_id = la.account_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'missing balance row for account %', la.account_id;
  END IF;
  RETURN NEW;
END $$;

COMMIT;
