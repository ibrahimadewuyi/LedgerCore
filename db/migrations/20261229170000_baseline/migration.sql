-- LedgerCore baseline. Design: docs/lld/db-baseline.md.
-- Applied files are never edited; a correction is a new migration.
-- Prisma does not add a transaction, so this file must: a failure then leaves nothing behind.
BEGIN;

-- Types ------------------------------------------------------------------------
CREATE TYPE user_role AS ENUM ('CUSTOMER', 'ADMIN');
CREATE TYPE user_status AS ENUM ('ACTIVE', 'DISABLED');
CREATE TYPE account_status AS ENUM ('ACTIVE', 'FROZEN', 'CLOSED');
CREATE TYPE ledger_account_type AS ENUM ('ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE');
CREATE TYPE ledger_account_kind AS ENUM ('CUSTOMER', 'SETTLEMENT_CLEARING');
CREATE TYPE ledger_tx_type AS ENUM ('DEPOSIT', 'WITHDRAWAL', 'TRANSFER', 'REVERSAL');
CREATE TYPE entry_direction AS ENUM ('DEBIT', 'CREDIT');
CREATE TYPE operation_status AS ENUM ('COMPLETED', 'REVERSED');
CREATE TYPE funding_type AS ENUM ('DEPOSIT', 'WITHDRAWAL');
CREATE TYPE actor_type AS ENUM ('USER', 'SERVICE', 'SYSTEM', 'ANONYMOUS');
CREATE TYPE audit_outcome AS ENUM ('SUCCESS', 'DENIED', 'FAILURE');
CREATE TYPE batch_status AS ENUM ('RECEIVED', 'PROCESSING', 'COMPLETED', 'FAILED', 'REJECTED');
CREATE TYPE match_status AS ENUM ('PENDING', 'MATCHED', 'AMOUNT_MISMATCH', 'CURRENCY_MISMATCH', 'TYPE_MISMATCH',
  'REVERSED_INTERNALLY', 'MISSING_INTERNAL', 'MISSING_EXTERNAL', 'DUPLICATE', 'INVALID');

-- Tables -----------------------------------------------------------------------
CREATE TABLE users (
  id                            uuid NOT NULL DEFAULT gen_random_uuid(),
  email                         varchar(254) NOT NULL,
  password_hash                 text NOT NULL,
  role                          user_role NOT NULL DEFAULT 'CUSTOMER',
  status                        user_status NOT NULL DEFAULT 'ACTIVE',
  created_at                    timestamptz NOT NULL DEFAULT now(),
  updated_at                    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT users_pkey PRIMARY KEY (id),
  CONSTRAINT users_email_key UNIQUE (email),
  CONSTRAINT users_email_lowercase_check CHECK (email = lower(email)),
  CONSTRAINT users_password_argon2id_check CHECK (password_hash LIKE '$argon2id$%')
);

CREATE TABLE refresh_tokens (
  id                            uuid NOT NULL DEFAULT gen_random_uuid(),
  user_id                       uuid NOT NULL,
  family_id                     uuid NOT NULL,
  token_hash                    bytea NOT NULL,
  replaced_by_id                uuid,
  expires_at                    timestamptz NOT NULL,
  used_at                       timestamptz,
  revoked_at                    timestamptz,
  ip_address                    inet,
  user_agent                    varchar(512),
  created_at                    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT refresh_tokens_pkey PRIMARY KEY (id),
  CONSTRAINT refresh_tokens_token_hash_key UNIQUE (token_hash),
  CONSTRAINT refresh_tokens_replaced_by_id_key UNIQUE (replaced_by_id),
  CONSTRAINT refresh_tokens_expiry_check CHECK (expires_at > created_at),
  CONSTRAINT refresh_tokens_hash_len_check CHECK (octet_length(token_hash) = 32),
  CONSTRAINT refresh_tokens_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT refresh_tokens_replaced_by_id_fkey
    FOREIGN KEY (replaced_by_id) REFERENCES refresh_tokens (id)
    ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE TABLE supported_currencies (
  code                          char(3) NOT NULL,
  name                          varchar(64) NOT NULL,
  minor_unit                    smallint NOT NULL,
  is_active                     boolean NOT NULL DEFAULT true,
  CONSTRAINT supported_currencies_pkey PRIMARY KEY (code),
  CONSTRAINT supported_currencies_code_check CHECK (code ~ '^[A-Z]{3}$'),
  CONSTRAINT supported_currencies_minor_unit_check CHECK (minor_unit BETWEEN 0 AND 4)
);

CREATE TABLE accounts (
  id                            uuid NOT NULL DEFAULT gen_random_uuid(),
  user_id                       uuid NOT NULL,
  account_number                varchar(10) NOT NULL,
  currency                      char(3) NOT NULL,
  status                        account_status NOT NULL DEFAULT 'ACTIVE',
  created_at                    timestamptz NOT NULL DEFAULT now(),
  updated_at                    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT accounts_pkey PRIMARY KEY (id),
  CONSTRAINT accounts_account_number_key UNIQUE (account_number),
  CONSTRAINT accounts_id_currency_key UNIQUE (id, currency),
  CONSTRAINT accounts_account_number_check CHECK (account_number ~ '^[0-9]{10}$'),
  CONSTRAINT accounts_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT accounts_currency_fkey
    FOREIGN KEY (currency) REFERENCES supported_currencies (code)
    ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE TABLE account_balances (
  account_id                    uuid NOT NULL,
  currency                      char(3) NOT NULL,
  balance_minor                 bigint NOT NULL DEFAULT 0,
  version                       bigint NOT NULL DEFAULT 0,
  updated_at                    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT account_balances_pkey PRIMARY KEY (account_id),
  CONSTRAINT account_balances_account_id_currency_key UNIQUE (account_id, currency),
  CONSTRAINT account_balances_non_negative_check CHECK (balance_minor >= 0),
  CONSTRAINT account_balances_version_check CHECK (version >= 0),
  CONSTRAINT account_balances_account_id_currency_fkey
    FOREIGN KEY (account_id, currency) REFERENCES accounts (id, currency)
    ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE TABLE ledger_accounts (
  id                            uuid NOT NULL DEFAULT gen_random_uuid(),
  code                          varchar(64) NOT NULL,
  name                          varchar(128) NOT NULL,
  type                          ledger_account_type NOT NULL,
  normal_balance                entry_direction NOT NULL,
  kind                          ledger_account_kind NOT NULL,
  currency                      char(3) NOT NULL,
  account_id                    uuid,
  created_at                    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ledger_accounts_pkey PRIMARY KEY (id),
  CONSTRAINT ledger_accounts_code_key UNIQUE (code),
  CONSTRAINT ledger_accounts_account_id_key UNIQUE (account_id),
  CONSTRAINT ledger_accounts_id_currency_key UNIQUE (id, currency),
  CONSTRAINT ledger_accounts_kind_check CHECK ((kind = 'CUSTOMER' AND account_id IS NOT NULL AND type = 'LIABILITY')
    OR (kind = 'SETTLEMENT_CLEARING' AND account_id IS NULL AND type = 'ASSET')),
  CONSTRAINT ledger_accounts_normal_balance_check CHECK ((type IN ('ASSET', 'EXPENSE') AND normal_balance = 'DEBIT')
    OR (type IN ('LIABILITY', 'EQUITY', 'REVENUE') AND normal_balance = 'CREDIT')),
  CONSTRAINT ledger_accounts_currency_fkey
    FOREIGN KEY (currency) REFERENCES supported_currencies (code)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT ledger_accounts_account_id_currency_fkey
    FOREIGN KEY (account_id, currency) REFERENCES accounts (id, currency)
    ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE TABLE ledger_transactions (
  id                            uuid NOT NULL DEFAULT gen_random_uuid(),
  type                          ledger_tx_type NOT NULL,
  currency                      char(3) NOT NULL,
  entry_count                   smallint NOT NULL,
  reverses_transaction_id       uuid,
  description                   varchar(255),
  posted_at                     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ledger_transactions_pkey PRIMARY KEY (id),
  CONSTRAINT ledger_transactions_reverses_transaction_id_key UNIQUE (reverses_transaction_id),
  CONSTRAINT ledger_transactions_id_currency_key UNIQUE (id, currency),
  CONSTRAINT ledger_transactions_entry_count_check CHECK (entry_count >= 2),
  CONSTRAINT ledger_transactions_reversal_check CHECK ((type = 'REVERSAL') = (reverses_transaction_id IS NOT NULL)),
  CONSTRAINT ledger_transactions_currency_fkey
    FOREIGN KEY (currency) REFERENCES supported_currencies (code)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT ledger_transactions_reverses_transaction_id_currency_fkey
    FOREIGN KEY (reverses_transaction_id, currency) REFERENCES ledger_transactions (id, currency)
    ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE TABLE ledger_entries (
  id                            uuid NOT NULL DEFAULT gen_random_uuid(),
  ledger_transaction_id         uuid NOT NULL,
  ledger_account_id             uuid NOT NULL,
  entry_no                      smallint NOT NULL,
  direction                     entry_direction NOT NULL,
  amount_minor                  bigint NOT NULL,
  currency                      char(3) NOT NULL,
  created_at                    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ledger_entries_pkey PRIMARY KEY (id),
  CONSTRAINT ledger_entries_ledger_transaction_id_entry_no_key UNIQUE (ledger_transaction_id, entry_no),
  CONSTRAINT ledger_entries_ledger_transaction_id_ledger_account_id_key UNIQUE (ledger_transaction_id, ledger_account_id),
  CONSTRAINT ledger_entries_amount_positive_check CHECK (amount_minor > 0),
  CONSTRAINT ledger_entries_entry_no_check CHECK (entry_no >= 1),
  CONSTRAINT ledger_entries_ledger_transaction_id_currency_fkey
    FOREIGN KEY (ledger_transaction_id, currency) REFERENCES ledger_transactions (id, currency)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT ledger_entries_ledger_account_id_currency_fkey
    FOREIGN KEY (ledger_account_id, currency) REFERENCES ledger_accounts (id, currency)
    ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE TABLE transfers (
  id                            uuid NOT NULL DEFAULT gen_random_uuid(),
  reference                     varchar(40) NOT NULL,
  source_account_id             uuid NOT NULL,
  destination_account_id        uuid NOT NULL,
  currency                      char(3) NOT NULL,
  amount_minor                  bigint NOT NULL,
  status                        operation_status NOT NULL DEFAULT 'COMPLETED',
  ledger_transaction_id         uuid NOT NULL,
  initiated_by_user_id          uuid NOT NULL,
  narration                     varchar(140),
  created_at                    timestamptz NOT NULL DEFAULT now(),
  reversed_at                   timestamptz,
  CONSTRAINT transfers_pkey PRIMARY KEY (id),
  CONSTRAINT transfers_reference_key UNIQUE (reference),
  CONSTRAINT transfers_ledger_transaction_id_key UNIQUE (ledger_transaction_id),
  CONSTRAINT transfers_amount_positive_check CHECK (amount_minor > 0),
  CONSTRAINT transfers_distinct_accounts_check CHECK (source_account_id <> destination_account_id),
  CONSTRAINT transfers_reversed_at_check CHECK ((status = 'REVERSED') = (reversed_at IS NOT NULL)),
  CONSTRAINT transfers_source_account_id_currency_fkey
    FOREIGN KEY (source_account_id, currency) REFERENCES accounts (id, currency)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT transfers_destination_account_id_currency_fkey
    FOREIGN KEY (destination_account_id, currency) REFERENCES accounts (id, currency)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT transfers_ledger_transaction_id_currency_fkey
    FOREIGN KEY (ledger_transaction_id, currency) REFERENCES ledger_transactions (id, currency)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT transfers_initiated_by_user_id_fkey
    FOREIGN KEY (initiated_by_user_id) REFERENCES users (id)
    ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE TABLE funding_operations (
  id                            uuid NOT NULL DEFAULT gen_random_uuid(),
  type                          funding_type NOT NULL,
  account_id                    uuid NOT NULL,
  currency                      char(3) NOT NULL,
  amount_minor                  bigint NOT NULL,
  provider                      varchar(32) NOT NULL,
  external_reference            varchar(128) NOT NULL,
  status                        operation_status NOT NULL DEFAULT 'COMPLETED',
  ledger_transaction_id         uuid NOT NULL,
  initiated_by_user_id          uuid NOT NULL,
  created_at                    timestamptz NOT NULL DEFAULT now(),
  reversed_at                   timestamptz,
  CONSTRAINT funding_operations_pkey PRIMARY KEY (id),
  CONSTRAINT funding_operations_ledger_transaction_id_key UNIQUE (ledger_transaction_id),
  CONSTRAINT funding_operations_provider_external_reference_key UNIQUE (provider, external_reference),
  CONSTRAINT funding_operations_amount_positive_check CHECK (amount_minor > 0),
  CONSTRAINT funding_operations_reversed_at_check CHECK ((status = 'REVERSED') = (reversed_at IS NOT NULL)),
  CONSTRAINT funding_operations_account_id_currency_fkey
    FOREIGN KEY (account_id, currency) REFERENCES accounts (id, currency)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT funding_operations_ledger_transaction_id_currency_fkey
    FOREIGN KEY (ledger_transaction_id, currency) REFERENCES ledger_transactions (id, currency)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT funding_operations_initiated_by_user_id_fkey
    FOREIGN KEY (initiated_by_user_id) REFERENCES users (id)
    ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE TABLE idempotency_keys (
  id                            uuid NOT NULL DEFAULT gen_random_uuid(),
  user_id                       uuid NOT NULL,
  operation                     varchar(40) NOT NULL,
  idempotency_key               varchar(128) NOT NULL,
  request_hash                  bytea NOT NULL,
  response_status               smallint,
  response_body                 jsonb,
  resource_id                   uuid,
  created_at                    timestamptz NOT NULL DEFAULT now(),
  expires_at                    timestamptz NOT NULL,
  CONSTRAINT idempotency_keys_pkey PRIMARY KEY (id),
  CONSTRAINT idempotency_keys_user_id_operation_idempotency_key_key UNIQUE (user_id, operation, idempotency_key),
  CONSTRAINT idempotency_keys_expiry_check CHECK (expires_at > created_at),
  CONSTRAINT idempotency_keys_hash_len_check CHECK (octet_length(request_hash) = 32),
  CONSTRAINT idempotency_keys_key_length_check CHECK (length(idempotency_key) BETWEEN 16 AND 128),
  CONSTRAINT idempotency_keys_response_check CHECK ((response_status IS NULL) = (response_body IS NULL)),
  CONSTRAINT idempotency_keys_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE TABLE audit_logs (
  id                            uuid NOT NULL DEFAULT gen_random_uuid(),
  actor_type                    actor_type NOT NULL,
  actor_id                      uuid,
  action                        varchar(64) NOT NULL,
  resource_type                 varchar(40) NOT NULL,
  resource_id                   varchar(64),
  outcome                       audit_outcome NOT NULL,
  metadata                      jsonb NOT NULL DEFAULT '{}',
  ip_address                    inet,
  request_id                    varchar(64),
  created_at                    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT audit_logs_pkey PRIMARY KEY (id),
  CONSTRAINT audit_logs_metadata_object_check CHECK (jsonb_typeof(metadata) = 'object'),
  CONSTRAINT audit_logs_user_actor_check CHECK (actor_type <> 'USER' OR actor_id IS NOT NULL)
);

CREATE TABLE reconciliation_batches (
  id                            uuid NOT NULL DEFAULT gen_random_uuid(),
  provider                      varchar(32) NOT NULL,
  file_name                     varchar(255) NOT NULL,
  file_sha256                   bytea NOT NULL,
  period_start                  timestamptz NOT NULL,
  period_end                    timestamptz NOT NULL,
  status                        batch_status NOT NULL DEFAULT 'RECEIVED',
  total_rows                    integer NOT NULL DEFAULT 0,
  processed_rows                integer NOT NULL DEFAULT 0,
  summary                       jsonb,
  error_message                 text,
  created_by_user_id            uuid NOT NULL,
  lease_expires_at              timestamptz,
  created_at                    timestamptz NOT NULL DEFAULT now(),
  completed_at                  timestamptz,
  CONSTRAINT reconciliation_batches_pkey PRIMARY KEY (id),
  CONSTRAINT reconciliation_batches_completed_check CHECK ((status = 'COMPLETED') = (completed_at IS NOT NULL)),
  CONSTRAINT reconciliation_batches_hash_len_check CHECK (octet_length(file_sha256) = 32),
  CONSTRAINT reconciliation_batches_period_check CHECK (period_end > period_start),
  CONSTRAINT reconciliation_batches_rows_check CHECK (total_rows >= 0 AND processed_rows BETWEEN 0 AND total_rows),
  CONSTRAINT reconciliation_batches_created_by_user_id_fkey
    FOREIGN KEY (created_by_user_id) REFERENCES users (id)
    ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE TABLE reconciliation_items (
  id                            uuid NOT NULL DEFAULT gen_random_uuid(),
  batch_id                      uuid NOT NULL,
  row_no                        integer,
  external_reference            varchar(128),
  type                          funding_type,
  currency                      char(3),
  amount_minor                  bigint,
  occurred_at                   timestamptz,
  raw                           jsonb,
  match_status                  match_status NOT NULL DEFAULT 'PENDING',
  matched_ledger_transaction_id uuid,
  detail                        varchar(255),
  created_at                    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT reconciliation_items_pkey PRIMARY KEY (id),
  CONSTRAINT reconciliation_items_batch_id_row_no_key UNIQUE (batch_id, row_no),
  CONSTRAINT reconciliation_items_data_check CHECK (match_status = 'INVALID'
    OR (external_reference IS NOT NULL AND type IS NOT NULL AND currency IS NOT NULL
        AND amount_minor IS NOT NULL AND amount_minor > 0)),
  CONSTRAINT reconciliation_items_match_link_check CHECK (match_status <> 'MATCHED' OR matched_ledger_transaction_id IS NOT NULL),
  CONSTRAINT reconciliation_items_row_check CHECK ((match_status = 'MISSING_EXTERNAL') = (row_no IS NULL)),
  CONSTRAINT reconciliation_items_batch_id_fkey
    FOREIGN KEY (batch_id) REFERENCES reconciliation_batches (id)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT reconciliation_items_matched_ledger_transaction_id_fkey
    FOREIGN KEY (matched_ledger_transaction_id) REFERENCES ledger_transactions (id)
    ON DELETE RESTRICT ON UPDATE RESTRICT
);

-- Indexes ----------------------------------------------------------------------
CREATE INDEX refresh_tokens_user_id_idx ON refresh_tokens (user_id);
CREATE INDEX refresh_tokens_expires_at_idx ON refresh_tokens (expires_at);
CREATE INDEX accounts_user_id_idx ON accounts (user_id);
CREATE INDEX ledger_transactions_posted_at_idx ON ledger_transactions (posted_at);
CREATE INDEX ledger_entries_ledger_account_id_created_at_id_idx ON ledger_entries (ledger_account_id, created_at, id);
CREATE INDEX transfers_source_account_id_created_at_idx ON transfers (source_account_id, created_at);
CREATE INDEX transfers_destination_account_id_created_at_idx ON transfers (destination_account_id, created_at);
CREATE INDEX funding_operations_account_id_created_at_idx ON funding_operations (account_id, created_at);
CREATE INDEX funding_operations_provider_created_at_idx ON funding_operations (provider, created_at);
CREATE INDEX idempotency_keys_expires_at_idx ON idempotency_keys (expires_at);
CREATE INDEX audit_logs_actor_id_created_at_idx ON audit_logs (actor_id, created_at);
CREATE INDEX audit_logs_resource_type_resource_id_created_at_idx ON audit_logs (resource_type, resource_id, created_at);
CREATE INDEX audit_logs_created_at_idx ON audit_logs (created_at);
CREATE INDEX reconciliation_batches_status_lease_expires_at_idx ON reconciliation_batches (status, lease_expires_at);
CREATE INDEX reconciliation_items_batch_id_match_status_idx ON reconciliation_items (batch_id, match_status);

-- Prisma requires these four for its one-to-one relations. A narrower unique constraint already
-- guarantees each of them.
CREATE UNIQUE INDEX ledger_accounts_account_id_currency_key ON ledger_accounts (account_id, currency);
CREATE UNIQUE INDEX ledger_transactions_reverses_transaction_id_currency_key
  ON ledger_transactions (reverses_transaction_id, currency);
CREATE UNIQUE INDEX transfers_ledger_transaction_id_currency_key ON transfers (ledger_transaction_id, currency);
CREATE UNIQUE INDEX funding_operations_ledger_transaction_id_currency_key
  ON funding_operations (ledger_transaction_id, currency);

-- Rules that hold for only some rows. Prisma cannot express these.
CREATE UNIQUE INDEX refresh_tokens_one_live_per_family_uidx
  ON refresh_tokens (family_id) WHERE used_at IS NULL AND revoked_at IS NULL;
CREATE UNIQUE INDEX ledger_accounts_one_clearing_per_currency_uidx
  ON ledger_accounts (currency) WHERE kind = 'SETTLEMENT_CLEARING';
CREATE UNIQUE INDEX reconciliation_batches_provider_file_uidx
  ON reconciliation_batches (provider, file_sha256) WHERE status <> 'REJECTED';
CREATE UNIQUE INDEX reconciliation_items_missing_external_uidx
  ON reconciliation_items (batch_id, matched_ledger_transaction_id) WHERE match_status = 'MISSING_EXTERNAL';
CREATE UNIQUE INDEX reconciliation_items_one_match_per_tx_uidx
  ON reconciliation_items (matched_ledger_transaction_id) WHERE match_status = 'MATCHED';

-- Immutability ---------------------------------------------------------------
CREATE FUNCTION reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% on % is forbidden: table is append-only', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END $$;

CREATE TRIGGER ledger_entries_immutable BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION reject_mutation();
CREATE TRIGGER ledger_entries_no_truncate BEFORE TRUNCATE ON ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION reject_mutation();
CREATE TRIGGER ledger_transactions_immutable BEFORE UPDATE OR DELETE ON ledger_transactions
  FOR EACH ROW EXECUTE FUNCTION reject_mutation();
CREATE TRIGGER ledger_transactions_no_truncate BEFORE TRUNCATE ON ledger_transactions
  FOR EACH STATEMENT EXECUTE FUNCTION reject_mutation();
CREATE TRIGGER ledger_accounts_immutable BEFORE UPDATE OR DELETE ON ledger_accounts
  FOR EACH ROW EXECUTE FUNCTION reject_mutation();
CREATE TRIGGER audit_logs_immutable BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION reject_mutation();
CREATE TRIGGER audit_logs_no_truncate BEFORE TRUNCATE ON audit_logs
  FOR EACH STATEMENT EXECUTE FUNCTION reject_mutation();

-- Added to the specification (LLD section 2): these tables must not be emptied either.
CREATE TRIGGER transfers_no_truncate BEFORE TRUNCATE ON transfers
  FOR EACH STATEMENT EXECUTE FUNCTION reject_mutation();
CREATE TRIGGER funding_operations_no_truncate BEFORE TRUNCATE ON funding_operations
  FOR EACH STATEMENT EXECUTE FUNCTION reject_mutation();
CREATE TRIGGER idempotency_keys_no_truncate BEFORE TRUNCATE ON idempotency_keys
  FOR EACH STATEMENT EXECUTE FUNCTION reject_mutation();
CREATE TRIGGER account_balances_no_truncate BEFORE TRUNCATE ON account_balances
  FOR EACH STATEMENT EXECUTE FUNCTION reject_mutation();

-- Transfers and funding: only COMPLETED -> REVERSED may change
CREATE FUNCTION guard_operation_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION '% rows cannot be deleted', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status <> 'COMPLETED' OR NEW.status <> 'REVERSED'
     OR (to_jsonb(NEW) - 'status' - 'reversed_at') IS DISTINCT FROM (to_jsonb(OLD) - 'status' - 'reversed_at') THEN
    RAISE EXCEPTION 'only COMPLETED -> REVERSED is permitted on %', TG_TABLE_NAME
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER transfers_guard BEFORE UPDATE OR DELETE ON transfers
  FOR EACH ROW EXECUTE FUNCTION guard_operation_update();
CREATE TRIGGER funding_operations_guard BEFORE UPDATE OR DELETE ON funding_operations
  FOR EACH ROW EXECUTE FUNCTION guard_operation_update();

-- Reference data --------------------------------------------------------------
CREATE FUNCTION guard_currency_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.code <> OLD.code OR NEW.minor_unit <> OLD.minor_unit THEN
    RAISE EXCEPTION 'currency code and minor_unit are immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER supported_currencies_guard BEFORE UPDATE ON supported_currencies
  FOR EACH ROW EXECUTE FUNCTION guard_currency_update();

CREATE FUNCTION create_clearing_account() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO public.ledger_accounts (code, name, type, normal_balance, kind, currency)
  VALUES ('CLEARING:' || NEW.code, NEW.code || ' settlement clearing',
          'ASSET', 'DEBIT', 'SETTLEMENT_CLEARING', NEW.code);
  RETURN NEW;
END $$;
CREATE TRIGGER supported_currencies_clearing AFTER INSERT ON supported_currencies
  FOR EACH ROW EXECUTE FUNCTION create_clearing_account();

-- Accounts --------------------------------------------------------------------
CREATE FUNCTION provision_account() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO public.account_balances (account_id, currency) VALUES (NEW.id, NEW.currency);
  INSERT INTO public.ledger_accounts (code, name, type, normal_balance, kind, currency, account_id)
  VALUES ('CUSTOMER:' || NEW.id, 'Customer ' || NEW.account_number,
          'LIABILITY', 'CREDIT', 'CUSTOMER', NEW.currency, NEW.id);
  RETURN NEW;
END $$;
CREATE TRIGGER accounts_provision AFTER INSERT ON accounts
  FOR EACH ROW EXECUTE FUNCTION provision_account();

CREATE FUNCTION guard_account_update() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (NEW.id, NEW.user_id, NEW.account_number, NEW.currency)
     IS DISTINCT FROM (OLD.id, OLD.user_id, OLD.account_number, OLD.currency) THEN
    RAISE EXCEPTION 'account identity columns are immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status = 'CLOSED' AND NEW.status <> 'CLOSED' THEN
    RAISE EXCEPTION 'a closed account cannot be reopened' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.status = 'CLOSED' AND (SELECT balance_minor FROM public.account_balances
                                WHERE account_id = NEW.id FOR UPDATE) <> 0 THEN
    RAISE EXCEPTION 'account with non-zero balance cannot be closed' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER accounts_guard BEFORE UPDATE ON accounts
  FOR EACH ROW EXECUTE FUNCTION guard_account_update();

-- Balance projection: the only writer of account_balances.balance_minor --------
CREATE FUNCTION apply_entry_to_balance() RETURNS trigger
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
    RAISE EXCEPTION 'account % is %', la.account_id, st USING ERRCODE = 'check_violation';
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
CREATE TRIGGER ledger_entries_apply_balance AFTER INSERT ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION apply_entry_to_balance();

-- Commit-time verification of a ledger transaction -----------------------------
CREATE FUNCTION assert_ledger_transaction(p_tx UUID) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  t  public.ledger_transactions%ROWTYPE;
  n  BIGINT;
  dr NUMERIC;
  cr NUMERIC;
  ok BOOLEAN;
BEGIN
  SELECT * INTO STRICT t FROM public.ledger_transactions WHERE id = p_tx;

  SELECT count(*),
         COALESCE(sum(amount_minor) FILTER (WHERE direction = 'DEBIT'), 0),
         COALESCE(sum(amount_minor) FILTER (WHERE direction = 'CREDIT'), 0)
    INTO n, dr, cr
    FROM public.ledger_entries WHERE ledger_transaction_id = p_tx;

  IF n < 2 OR n <> t.entry_count THEN
    RAISE EXCEPTION 'ledger transaction %: expected % entries, found %', p_tx, t.entry_count, n
      USING ERRCODE = 'check_violation';
  END IF;
  IF dr <> cr THEN
    RAISE EXCEPTION 'ledger transaction % is unbalanced: debits % credits %', p_tx, dr, cr
      USING ERRCODE = 'check_violation';
  END IF;

  IF t.type = 'TRANSFER' THEN
    SELECT n = 2 AND EXISTS (
      SELECT 1 FROM public.transfers x
        JOIN public.ledger_accounts s ON s.account_id = x.source_account_id
        JOIN public.ledger_accounts d ON d.account_id = x.destination_account_id
        JOIN public.ledger_entries es ON es.ledger_transaction_id = p_tx AND es.ledger_account_id = s.id
             AND es.direction = 'DEBIT' AND es.amount_minor = x.amount_minor
        JOIN public.ledger_entries ed ON ed.ledger_transaction_id = p_tx AND ed.ledger_account_id = d.id
             AND ed.direction = 'CREDIT' AND ed.amount_minor = x.amount_minor
       WHERE x.ledger_transaction_id = p_tx) INTO ok;
  ELSIF t.type IN ('DEPOSIT','WITHDRAWAL') THEN
    SELECT n = 2 AND EXISTS (
      SELECT 1 FROM public.funding_operations f
        JOIN public.ledger_accounts c ON c.account_id = f.account_id
        JOIN public.ledger_accounts k ON k.currency = f.currency AND k.kind = 'SETTLEMENT_CLEARING'
        JOIN public.ledger_entries ec ON ec.ledger_transaction_id = p_tx AND ec.ledger_account_id = c.id
             AND ec.amount_minor = f.amount_minor
             AND ec.direction = (CASE f.type WHEN 'DEPOSIT' THEN 'CREDIT' ELSE 'DEBIT' END)::public.entry_direction
        JOIN public.ledger_entries ek ON ek.ledger_transaction_id = p_tx AND ek.ledger_account_id = k.id
             AND ek.amount_minor = f.amount_minor
             AND ek.direction = (CASE f.type WHEN 'DEPOSIT' THEN 'DEBIT' ELSE 'CREDIT' END)::public.entry_direction
       WHERE f.ledger_transaction_id = p_tx AND f.type::text = t.type::text) INTO ok;
  ELSE  -- REVERSAL: exact mirror of a non-reversal, and the source document is marked REVERSED
    SELECT o.type <> 'REVERSAL' AND o.entry_count = n
       AND NOT EXISTS (
             SELECT 1 FROM public.ledger_entries oe
              WHERE oe.ledger_transaction_id = o.id
                AND NOT EXISTS (
                      SELECT 1 FROM public.ledger_entries re
                       WHERE re.ledger_transaction_id = p_tx
                         AND re.ledger_account_id = oe.ledger_account_id
                         AND re.amount_minor = oe.amount_minor
                         AND re.direction <> oe.direction))
       AND (EXISTS (SELECT 1 FROM public.transfers x WHERE x.ledger_transaction_id = o.id AND x.status = 'REVERSED')
         OR EXISTS (SELECT 1 FROM public.funding_operations f WHERE f.ledger_transaction_id = o.id AND f.status = 'REVERSED'))
      INTO ok
      FROM public.ledger_transactions o WHERE o.id = t.reverses_transaction_id;
  END IF;

  -- A posting belongs to exactly one kind of business record
  IF (t.type <> 'TRANSFER' AND EXISTS (SELECT 1 FROM public.transfers WHERE ledger_transaction_id = p_tx))
     OR (t.type NOT IN ('DEPOSIT','WITHDRAWAL')
         AND EXISTS (SELECT 1 FROM public.funding_operations WHERE ledger_transaction_id = p_tx)) THEN
    ok := false;
  END IF;

  IF ok IS NOT TRUE THEN
    RAISE EXCEPTION 'ledger transaction % does not match its business record (%)', p_tx, t.type
      USING ERRCODE = 'check_violation';
  END IF;
END $$;

CREATE FUNCTION trg_assert_from_transaction() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN PERFORM public.assert_ledger_transaction(NEW.id); RETURN NULL; END $$;
CREATE FUNCTION trg_assert_from_child() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN PERFORM public.assert_ledger_transaction(NEW.ledger_transaction_id); RETURN NULL; END $$;

CREATE CONSTRAINT TRIGGER ledger_transactions_verify AFTER INSERT ON ledger_transactions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION trg_assert_from_transaction();
CREATE CONSTRAINT TRIGGER ledger_entries_verify AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION trg_assert_from_child();
CREATE CONSTRAINT TRIGGER transfers_verify AFTER INSERT ON transfers
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION trg_assert_from_child();
CREATE CONSTRAINT TRIGGER funding_operations_verify AFTER INSERT ON funding_operations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION trg_assert_from_child();

-- A REVERSED status must be backed by a reversal posting
CREATE FUNCTION assert_reversal_exists() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.status = 'REVERSED' AND NOT EXISTS (
       SELECT 1 FROM public.ledger_transactions WHERE reverses_transaction_id = NEW.ledger_transaction_id) THEN
    RAISE EXCEPTION '% % marked REVERSED without a reversal posting', TG_TABLE_NAME, NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER transfers_reversal_verify AFTER INSERT OR UPDATE ON transfers
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION assert_reversal_exists();
CREATE CONSTRAINT TRIGGER funding_operations_reversal_verify AFTER INSERT OR UPDATE ON funding_operations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION assert_reversal_exists();

-- Idempotency ------------------------------------------------------------------
CREATE FUNCTION assert_idempotency_complete() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.idempotency_keys WHERE id = NEW.id AND response_status IS NULL) THEN
    RAISE EXCEPTION 'idempotency key % committed without a result', NEW.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER idempotency_keys_complete AFTER INSERT ON idempotency_keys
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION assert_idempotency_complete();

CREATE FUNCTION guard_idempotency() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.expires_at > now() THEN
      RAISE EXCEPTION 'unexpired idempotency keys cannot be deleted' USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.response_status IS NOT NULL
     OR (NEW.user_id, NEW.operation, NEW.idempotency_key, NEW.request_hash)
        IS DISTINCT FROM (OLD.user_id, OLD.operation, OLD.idempotency_key, OLD.request_hash) THEN
    RAISE EXCEPTION 'a recorded idempotency result is immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER idempotency_keys_guard BEFORE UPDATE OR DELETE ON idempotency_keys
  FOR EACH ROW EXECUTE FUNCTION guard_idempotency();

-- The reconciliation role may only write audit events as a SERVICE actor
CREATE FUNCTION guard_audit_actor() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_user = 'ledgercore_recon' AND NEW.actor_type <> 'SERVICE' THEN
    RAISE EXCEPTION 'reconciliation service may only record SERVICE events' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER audit_logs_actor_guard BEFORE INSERT ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION guard_audit_actor();

-- Every trigger also runs in a replica session (ADR-017) -----------------------
ALTER TABLE ledger_entries ENABLE ALWAYS TRIGGER ledger_entries_immutable;
ALTER TABLE ledger_entries ENABLE ALWAYS TRIGGER ledger_entries_no_truncate;
ALTER TABLE ledger_transactions ENABLE ALWAYS TRIGGER ledger_transactions_immutable;
ALTER TABLE ledger_transactions ENABLE ALWAYS TRIGGER ledger_transactions_no_truncate;
ALTER TABLE ledger_accounts ENABLE ALWAYS TRIGGER ledger_accounts_immutable;
ALTER TABLE audit_logs ENABLE ALWAYS TRIGGER audit_logs_immutable;
ALTER TABLE audit_logs ENABLE ALWAYS TRIGGER audit_logs_no_truncate;
ALTER TABLE transfers ENABLE ALWAYS TRIGGER transfers_no_truncate;
ALTER TABLE funding_operations ENABLE ALWAYS TRIGGER funding_operations_no_truncate;
ALTER TABLE idempotency_keys ENABLE ALWAYS TRIGGER idempotency_keys_no_truncate;
ALTER TABLE account_balances ENABLE ALWAYS TRIGGER account_balances_no_truncate;
ALTER TABLE transfers ENABLE ALWAYS TRIGGER transfers_guard;
ALTER TABLE funding_operations ENABLE ALWAYS TRIGGER funding_operations_guard;
ALTER TABLE supported_currencies ENABLE ALWAYS TRIGGER supported_currencies_guard;
ALTER TABLE supported_currencies ENABLE ALWAYS TRIGGER supported_currencies_clearing;
ALTER TABLE accounts ENABLE ALWAYS TRIGGER accounts_provision;
ALTER TABLE accounts ENABLE ALWAYS TRIGGER accounts_guard;
ALTER TABLE ledger_entries ENABLE ALWAYS TRIGGER ledger_entries_apply_balance;
ALTER TABLE ledger_transactions ENABLE ALWAYS TRIGGER ledger_transactions_verify;
ALTER TABLE ledger_entries ENABLE ALWAYS TRIGGER ledger_entries_verify;
ALTER TABLE transfers ENABLE ALWAYS TRIGGER transfers_verify;
ALTER TABLE funding_operations ENABLE ALWAYS TRIGGER funding_operations_verify;
ALTER TABLE transfers ENABLE ALWAYS TRIGGER transfers_reversal_verify;
ALTER TABLE funding_operations ENABLE ALWAYS TRIGGER funding_operations_reversal_verify;
ALTER TABLE idempotency_keys ENABLE ALWAYS TRIGGER idempotency_keys_complete;
ALTER TABLE idempotency_keys ENABLE ALWAYS TRIGGER idempotency_keys_guard;
ALTER TABLE audit_logs ENABLE ALWAYS TRIGGER audit_logs_actor_guard;

-- Grants -----------------------------------------------------------------------
-- Provisioning already withholds EXECUTE from PUBLIC; repeated here so the rule does not depend on it.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO ledgercore_api, ledgercore_recon;

-- ledgercore_api inserts only what it alone knows. The database sets the id, the creation time and
-- the starting status. If an insert fails with 42501, do not fix it by widening a grant (LLD section 4).
GRANT SELECT ON users, refresh_tokens, supported_currencies, accounts, account_balances, ledger_accounts,
  ledger_transactions, ledger_entries, transfers, funding_operations, idempotency_keys, audit_logs
  TO ledgercore_api;

GRANT INSERT (email, password_hash, updated_at),
      UPDATE (email, password_hash, updated_at) ON users TO ledgercore_api;
GRANT INSERT (user_id, family_id, token_hash, expires_at, ip_address, user_agent),
      UPDATE (used_at, revoked_at, replaced_by_id) ON refresh_tokens TO ledgercore_api;
GRANT INSERT (user_id, account_number, currency, updated_at),
      UPDATE (status, updated_at) ON accounts TO ledgercore_api;
-- SELECT ... FOR UPDATE needs UPDATE on at least one column; updated_at cannot move money.
GRANT UPDATE (updated_at) ON account_balances TO ledgercore_api;
GRANT INSERT (type, currency, entry_count, reverses_transaction_id, description)
  ON ledger_transactions TO ledgercore_api;
GRANT INSERT (ledger_transaction_id, ledger_account_id, entry_no, direction, amount_minor, currency)
  ON ledger_entries TO ledgercore_api;
GRANT INSERT (reference, source_account_id, destination_account_id, currency, amount_minor,
              ledger_transaction_id, initiated_by_user_id, narration),
      UPDATE (status, reversed_at) ON transfers TO ledgercore_api;
GRANT INSERT (type, account_id, currency, amount_minor, provider, external_reference,
              ledger_transaction_id, initiated_by_user_id),
      UPDATE (status, reversed_at) ON funding_operations TO ledgercore_api;
GRANT INSERT (user_id, operation, idempotency_key, request_hash, response_status, response_body,
              resource_id, expires_at),
      UPDATE (response_status, response_body, resource_id) ON idempotency_keys TO ledgercore_api;
GRANT INSERT (actor_type, actor_id, action, resource_type, resource_id, outcome, metadata, ip_address, request_id)
  ON audit_logs TO ledgercore_api;

-- Reads only. Write grants arrive in phase 14, when this role can log in.
GRANT SELECT ON supported_currencies, accounts, account_balances, ledger_accounts, ledger_transactions,
  ledger_entries, transfers, funding_operations TO ledgercore_recon;

-- Seed. The trigger creates each currency's clearing account ----------------------
INSERT INTO supported_currencies (code, name, minor_unit) VALUES
  ('NGN', 'Nigerian naira', 2),
  ('USD', 'US dollar', 2),
  ('GBP', 'Pound sterling', 2),
  ('JPY', 'Japanese yen', 0),
  ('KWD', 'Kuwaiti dinar', 3);

COMMIT;
