--
-- PostgreSQL database dump
--

\restrict ledgercore


SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: account_status; Type: TYPE; Schema: public; Owner: ledgercore_owner
--

CREATE TYPE public.account_status AS ENUM (
    'ACTIVE',
    'FROZEN',
    'CLOSED'
);


ALTER TYPE public.account_status OWNER TO ledgercore_owner;

--
-- Name: actor_type; Type: TYPE; Schema: public; Owner: ledgercore_owner
--

CREATE TYPE public.actor_type AS ENUM (
    'USER',
    'SERVICE',
    'SYSTEM',
    'ANONYMOUS'
);


ALTER TYPE public.actor_type OWNER TO ledgercore_owner;

--
-- Name: audit_outcome; Type: TYPE; Schema: public; Owner: ledgercore_owner
--

CREATE TYPE public.audit_outcome AS ENUM (
    'SUCCESS',
    'DENIED',
    'FAILURE'
);


ALTER TYPE public.audit_outcome OWNER TO ledgercore_owner;

--
-- Name: batch_status; Type: TYPE; Schema: public; Owner: ledgercore_owner
--

CREATE TYPE public.batch_status AS ENUM (
    'RECEIVED',
    'PROCESSING',
    'COMPLETED',
    'FAILED',
    'REJECTED'
);


ALTER TYPE public.batch_status OWNER TO ledgercore_owner;

--
-- Name: entry_direction; Type: TYPE; Schema: public; Owner: ledgercore_owner
--

CREATE TYPE public.entry_direction AS ENUM (
    'DEBIT',
    'CREDIT'
);


ALTER TYPE public.entry_direction OWNER TO ledgercore_owner;

--
-- Name: funding_type; Type: TYPE; Schema: public; Owner: ledgercore_owner
--

CREATE TYPE public.funding_type AS ENUM (
    'DEPOSIT',
    'WITHDRAWAL'
);


ALTER TYPE public.funding_type OWNER TO ledgercore_owner;

--
-- Name: ledger_account_kind; Type: TYPE; Schema: public; Owner: ledgercore_owner
--

CREATE TYPE public.ledger_account_kind AS ENUM (
    'CUSTOMER',
    'SETTLEMENT_CLEARING'
);


ALTER TYPE public.ledger_account_kind OWNER TO ledgercore_owner;

--
-- Name: ledger_account_type; Type: TYPE; Schema: public; Owner: ledgercore_owner
--

CREATE TYPE public.ledger_account_type AS ENUM (
    'ASSET',
    'LIABILITY',
    'EQUITY',
    'REVENUE',
    'EXPENSE'
);


ALTER TYPE public.ledger_account_type OWNER TO ledgercore_owner;

--
-- Name: ledger_tx_type; Type: TYPE; Schema: public; Owner: ledgercore_owner
--

CREATE TYPE public.ledger_tx_type AS ENUM (
    'DEPOSIT',
    'WITHDRAWAL',
    'TRANSFER',
    'REVERSAL'
);


ALTER TYPE public.ledger_tx_type OWNER TO ledgercore_owner;

--
-- Name: match_status; Type: TYPE; Schema: public; Owner: ledgercore_owner
--

CREATE TYPE public.match_status AS ENUM (
    'PENDING',
    'MATCHED',
    'AMOUNT_MISMATCH',
    'CURRENCY_MISMATCH',
    'TYPE_MISMATCH',
    'REVERSED_INTERNALLY',
    'MISSING_INTERNAL',
    'MISSING_EXTERNAL',
    'DUPLICATE',
    'INVALID'
);


ALTER TYPE public.match_status OWNER TO ledgercore_owner;

--
-- Name: operation_status; Type: TYPE; Schema: public; Owner: ledgercore_owner
--

CREATE TYPE public.operation_status AS ENUM (
    'COMPLETED',
    'REVERSED'
);


ALTER TYPE public.operation_status OWNER TO ledgercore_owner;

--
-- Name: user_role; Type: TYPE; Schema: public; Owner: ledgercore_owner
--

CREATE TYPE public.user_role AS ENUM (
    'CUSTOMER',
    'ADMIN'
);


ALTER TYPE public.user_role OWNER TO ledgercore_owner;

--
-- Name: user_status; Type: TYPE; Schema: public; Owner: ledgercore_owner
--

CREATE TYPE public.user_status AS ENUM (
    'ACTIVE',
    'DISABLED'
);


ALTER TYPE public.user_status OWNER TO ledgercore_owner;

--
-- Name: apply_entry_to_balance(); Type: FUNCTION; Schema: public; Owner: ledgercore_owner
--

CREATE FUNCTION public.apply_entry_to_balance() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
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


ALTER FUNCTION public.apply_entry_to_balance() OWNER TO ledgercore_owner;

--
-- Name: assert_idempotency_complete(); Type: FUNCTION; Schema: public; Owner: ledgercore_owner
--

CREATE FUNCTION public.assert_idempotency_complete() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.idempotency_keys WHERE id = NEW.id AND response_status IS NULL) THEN
    RAISE EXCEPTION 'idempotency key % committed without a result', NEW.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;


ALTER FUNCTION public.assert_idempotency_complete() OWNER TO ledgercore_owner;

--
-- Name: assert_ledger_transaction(uuid); Type: FUNCTION; Schema: public; Owner: ledgercore_owner
--

CREATE FUNCTION public.assert_ledger_transaction(p_tx uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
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


ALTER FUNCTION public.assert_ledger_transaction(p_tx uuid) OWNER TO ledgercore_owner;

--
-- Name: assert_reversal_exists(); Type: FUNCTION; Schema: public; Owner: ledgercore_owner
--

CREATE FUNCTION public.assert_reversal_exists() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF NEW.status = 'REVERSED' AND NOT EXISTS (
       SELECT 1 FROM public.ledger_transactions WHERE reverses_transaction_id = NEW.ledger_transaction_id) THEN
    RAISE EXCEPTION '% % marked REVERSED without a reversal posting', TG_TABLE_NAME, NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;


ALTER FUNCTION public.assert_reversal_exists() OWNER TO ledgercore_owner;

--
-- Name: create_clearing_account(); Type: FUNCTION; Schema: public; Owner: ledgercore_owner
--

CREATE FUNCTION public.create_clearing_account() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  INSERT INTO public.ledger_accounts (code, name, type, normal_balance, kind, currency)
  VALUES ('CLEARING:' || NEW.code, NEW.code || ' settlement clearing',
          'ASSET', 'DEBIT', 'SETTLEMENT_CLEARING', NEW.code);
  RETURN NEW;
END $$;


ALTER FUNCTION public.create_clearing_account() OWNER TO ledgercore_owner;

--
-- Name: guard_account_update(); Type: FUNCTION; Schema: public; Owner: ledgercore_owner
--

CREATE FUNCTION public.guard_account_update() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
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


ALTER FUNCTION public.guard_account_update() OWNER TO ledgercore_owner;

--
-- Name: guard_audit_actor(); Type: FUNCTION; Schema: public; Owner: ledgercore_owner
--

CREATE FUNCTION public.guard_audit_actor() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF current_user = 'ledgercore_recon' AND NEW.actor_type <> 'SERVICE' THEN
    RAISE EXCEPTION 'reconciliation service may only record SERVICE events' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;


ALTER FUNCTION public.guard_audit_actor() OWNER TO ledgercore_owner;

--
-- Name: guard_currency_update(); Type: FUNCTION; Schema: public; Owner: ledgercore_owner
--

CREATE FUNCTION public.guard_currency_update() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.code <> OLD.code OR NEW.minor_unit <> OLD.minor_unit THEN
    RAISE EXCEPTION 'currency code and minor_unit are immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;


ALTER FUNCTION public.guard_currency_update() OWNER TO ledgercore_owner;

--
-- Name: guard_idempotency(); Type: FUNCTION; Schema: public; Owner: ledgercore_owner
--

CREATE FUNCTION public.guard_idempotency() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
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


ALTER FUNCTION public.guard_idempotency() OWNER TO ledgercore_owner;

--
-- Name: guard_operation_update(); Type: FUNCTION; Schema: public; Owner: ledgercore_owner
--

CREATE FUNCTION public.guard_operation_update() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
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


ALTER FUNCTION public.guard_operation_update() OWNER TO ledgercore_owner;

--
-- Name: provision_account(); Type: FUNCTION; Schema: public; Owner: ledgercore_owner
--

CREATE FUNCTION public.provision_account() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  INSERT INTO public.account_balances (account_id, currency) VALUES (NEW.id, NEW.currency);
  INSERT INTO public.ledger_accounts (code, name, type, normal_balance, kind, currency, account_id)
  VALUES ('CUSTOMER:' || NEW.id, 'Customer ' || NEW.account_number,
          'LIABILITY', 'CREDIT', 'CUSTOMER', NEW.currency, NEW.id);
  RETURN NEW;
END $$;


ALTER FUNCTION public.provision_account() OWNER TO ledgercore_owner;

--
-- Name: reject_mutation(); Type: FUNCTION; Schema: public; Owner: ledgercore_owner
--

CREATE FUNCTION public.reject_mutation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION '% on % is forbidden: table is append-only', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END $$;


ALTER FUNCTION public.reject_mutation() OWNER TO ledgercore_owner;

--
-- Name: trg_assert_from_child(); Type: FUNCTION; Schema: public; Owner: ledgercore_owner
--

CREATE FUNCTION public.trg_assert_from_child() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN PERFORM public.assert_ledger_transaction(NEW.ledger_transaction_id); RETURN NULL; END $$;


ALTER FUNCTION public.trg_assert_from_child() OWNER TO ledgercore_owner;

--
-- Name: trg_assert_from_transaction(); Type: FUNCTION; Schema: public; Owner: ledgercore_owner
--

CREATE FUNCTION public.trg_assert_from_transaction() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN PERFORM public.assert_ledger_transaction(NEW.id); RETURN NULL; END $$;


ALTER FUNCTION public.trg_assert_from_transaction() OWNER TO ledgercore_owner;

SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: _prisma_migrations; Type: TABLE; Schema: public; Owner: ledgercore_owner
--

CREATE TABLE public._prisma_migrations (
    id character varying(36) NOT NULL,
    checksum character varying(64) NOT NULL,
    finished_at timestamp with time zone,
    migration_name character varying(255) NOT NULL,
    logs text,
    rolled_back_at timestamp with time zone,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    applied_steps_count integer DEFAULT 0 NOT NULL
);


ALTER TABLE public._prisma_migrations OWNER TO ledgercore_owner;

--
-- Name: account_balances; Type: TABLE; Schema: public; Owner: ledgercore_owner
--

CREATE TABLE public.account_balances (
    account_id uuid NOT NULL,
    currency character(3) NOT NULL,
    balance_minor bigint DEFAULT 0 NOT NULL,
    version bigint DEFAULT 0 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT account_balances_non_negative_check CHECK ((balance_minor >= 0)),
    CONSTRAINT account_balances_version_check CHECK ((version >= 0))
);


ALTER TABLE public.account_balances OWNER TO ledgercore_owner;

--
-- Name: accounts; Type: TABLE; Schema: public; Owner: ledgercore_owner
--

CREATE TABLE public.accounts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    account_number character varying(10) NOT NULL,
    currency character(3) NOT NULL,
    status public.account_status DEFAULT 'ACTIVE'::public.account_status NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT accounts_account_number_check CHECK (((account_number)::text ~ '^[0-9]{10}$'::text))
);


ALTER TABLE public.accounts OWNER TO ledgercore_owner;

--
-- Name: audit_logs; Type: TABLE; Schema: public; Owner: ledgercore_owner
--

CREATE TABLE public.audit_logs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    actor_type public.actor_type NOT NULL,
    actor_id uuid,
    action character varying(64) NOT NULL,
    resource_type character varying(40) NOT NULL,
    resource_id character varying(64),
    outcome public.audit_outcome NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    ip_address inet,
    request_id character varying(64),
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT audit_logs_metadata_object_check CHECK ((jsonb_typeof(metadata) = 'object'::text)),
    CONSTRAINT audit_logs_user_actor_check CHECK (((actor_type <> 'USER'::public.actor_type) OR (actor_id IS NOT NULL)))
);


ALTER TABLE public.audit_logs OWNER TO ledgercore_owner;

--
-- Name: funding_operations; Type: TABLE; Schema: public; Owner: ledgercore_owner
--

CREATE TABLE public.funding_operations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    type public.funding_type NOT NULL,
    account_id uuid NOT NULL,
    currency character(3) NOT NULL,
    amount_minor bigint NOT NULL,
    provider character varying(32) NOT NULL,
    external_reference character varying(128) NOT NULL,
    status public.operation_status DEFAULT 'COMPLETED'::public.operation_status NOT NULL,
    ledger_transaction_id uuid NOT NULL,
    initiated_by_user_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    reversed_at timestamp with time zone,
    CONSTRAINT funding_operations_amount_positive_check CHECK ((amount_minor > 0)),
    CONSTRAINT funding_operations_reversed_at_check CHECK (((status = 'REVERSED'::public.operation_status) = (reversed_at IS NOT NULL)))
);


ALTER TABLE public.funding_operations OWNER TO ledgercore_owner;

--
-- Name: idempotency_keys; Type: TABLE; Schema: public; Owner: ledgercore_owner
--

CREATE TABLE public.idempotency_keys (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    operation character varying(40) NOT NULL,
    idempotency_key character varying(128) NOT NULL,
    request_hash bytea NOT NULL,
    response_status smallint,
    response_body jsonb,
    resource_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    CONSTRAINT idempotency_keys_expiry_check CHECK ((expires_at > created_at)),
    CONSTRAINT idempotency_keys_hash_len_check CHECK ((octet_length(request_hash) = 32)),
    CONSTRAINT idempotency_keys_key_length_check CHECK (((length((idempotency_key)::text) >= 16) AND (length((idempotency_key)::text) <= 128))),
    CONSTRAINT idempotency_keys_response_check CHECK (((response_status IS NULL) = (response_body IS NULL)))
);


ALTER TABLE public.idempotency_keys OWNER TO ledgercore_owner;

--
-- Name: ledger_accounts; Type: TABLE; Schema: public; Owner: ledgercore_owner
--

CREATE TABLE public.ledger_accounts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    code character varying(64) NOT NULL,
    name character varying(128) NOT NULL,
    type public.ledger_account_type NOT NULL,
    normal_balance public.entry_direction NOT NULL,
    kind public.ledger_account_kind NOT NULL,
    currency character(3) NOT NULL,
    account_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT ledger_accounts_kind_check CHECK ((((kind = 'CUSTOMER'::public.ledger_account_kind) AND (account_id IS NOT NULL) AND (type = 'LIABILITY'::public.ledger_account_type)) OR ((kind = 'SETTLEMENT_CLEARING'::public.ledger_account_kind) AND (account_id IS NULL) AND (type = 'ASSET'::public.ledger_account_type)))),
    CONSTRAINT ledger_accounts_normal_balance_check CHECK ((((type = ANY (ARRAY['ASSET'::public.ledger_account_type, 'EXPENSE'::public.ledger_account_type])) AND (normal_balance = 'DEBIT'::public.entry_direction)) OR ((type = ANY (ARRAY['LIABILITY'::public.ledger_account_type, 'EQUITY'::public.ledger_account_type, 'REVENUE'::public.ledger_account_type])) AND (normal_balance = 'CREDIT'::public.entry_direction))))
);


ALTER TABLE public.ledger_accounts OWNER TO ledgercore_owner;

--
-- Name: ledger_entries; Type: TABLE; Schema: public; Owner: ledgercore_owner
--

CREATE TABLE public.ledger_entries (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    ledger_transaction_id uuid NOT NULL,
    ledger_account_id uuid NOT NULL,
    entry_no smallint NOT NULL,
    direction public.entry_direction NOT NULL,
    amount_minor bigint NOT NULL,
    currency character(3) NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT ledger_entries_amount_positive_check CHECK ((amount_minor > 0)),
    CONSTRAINT ledger_entries_entry_no_check CHECK ((entry_no >= 1))
);


ALTER TABLE public.ledger_entries OWNER TO ledgercore_owner;

--
-- Name: ledger_transactions; Type: TABLE; Schema: public; Owner: ledgercore_owner
--

CREATE TABLE public.ledger_transactions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    type public.ledger_tx_type NOT NULL,
    currency character(3) NOT NULL,
    entry_count smallint NOT NULL,
    reverses_transaction_id uuid,
    description character varying(255),
    posted_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT ledger_transactions_entry_count_check CHECK ((entry_count >= 2)),
    CONSTRAINT ledger_transactions_reversal_check CHECK (((type = 'REVERSAL'::public.ledger_tx_type) = (reverses_transaction_id IS NOT NULL)))
);


ALTER TABLE public.ledger_transactions OWNER TO ledgercore_owner;

--
-- Name: reconciliation_batches; Type: TABLE; Schema: public; Owner: ledgercore_owner
--

CREATE TABLE public.reconciliation_batches (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    provider character varying(32) NOT NULL,
    file_name character varying(255) NOT NULL,
    file_sha256 bytea NOT NULL,
    period_start timestamp with time zone NOT NULL,
    period_end timestamp with time zone NOT NULL,
    status public.batch_status DEFAULT 'RECEIVED'::public.batch_status NOT NULL,
    total_rows integer DEFAULT 0 NOT NULL,
    processed_rows integer DEFAULT 0 NOT NULL,
    summary jsonb,
    error_message text,
    created_by_user_id uuid NOT NULL,
    lease_expires_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    CONSTRAINT reconciliation_batches_completed_check CHECK (((status = 'COMPLETED'::public.batch_status) = (completed_at IS NOT NULL))),
    CONSTRAINT reconciliation_batches_hash_len_check CHECK ((octet_length(file_sha256) = 32)),
    CONSTRAINT reconciliation_batches_period_check CHECK ((period_end > period_start)),
    CONSTRAINT reconciliation_batches_rows_check CHECK (((total_rows >= 0) AND ((processed_rows >= 0) AND (processed_rows <= total_rows))))
);


ALTER TABLE public.reconciliation_batches OWNER TO ledgercore_owner;

--
-- Name: reconciliation_items; Type: TABLE; Schema: public; Owner: ledgercore_owner
--

CREATE TABLE public.reconciliation_items (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    batch_id uuid NOT NULL,
    row_no integer,
    external_reference character varying(128),
    type public.funding_type,
    currency character(3),
    amount_minor bigint,
    occurred_at timestamp with time zone,
    raw jsonb,
    match_status public.match_status DEFAULT 'PENDING'::public.match_status NOT NULL,
    matched_ledger_transaction_id uuid,
    detail character varying(255),
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT reconciliation_items_data_check CHECK (((match_status = 'INVALID'::public.match_status) OR ((external_reference IS NOT NULL) AND (type IS NOT NULL) AND (currency IS NOT NULL) AND (amount_minor IS NOT NULL) AND (amount_minor > 0)))),
    CONSTRAINT reconciliation_items_match_link_check CHECK (((match_status <> 'MATCHED'::public.match_status) OR (matched_ledger_transaction_id IS NOT NULL))),
    CONSTRAINT reconciliation_items_row_check CHECK (((match_status = 'MISSING_EXTERNAL'::public.match_status) = (row_no IS NULL)))
);


ALTER TABLE public.reconciliation_items OWNER TO ledgercore_owner;

--
-- Name: refresh_tokens; Type: TABLE; Schema: public; Owner: ledgercore_owner
--

CREATE TABLE public.refresh_tokens (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    family_id uuid NOT NULL,
    token_hash bytea NOT NULL,
    replaced_by_id uuid,
    expires_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone,
    revoked_at timestamp with time zone,
    ip_address inet,
    user_agent character varying(512),
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT refresh_tokens_expiry_check CHECK ((expires_at > created_at)),
    CONSTRAINT refresh_tokens_hash_len_check CHECK ((octet_length(token_hash) = 32))
);


ALTER TABLE public.refresh_tokens OWNER TO ledgercore_owner;

--
-- Name: supported_currencies; Type: TABLE; Schema: public; Owner: ledgercore_owner
--

CREATE TABLE public.supported_currencies (
    code character(3) NOT NULL,
    name character varying(64) NOT NULL,
    minor_unit smallint NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    CONSTRAINT supported_currencies_code_check CHECK ((code ~ '^[A-Z]{3}$'::text)),
    CONSTRAINT supported_currencies_minor_unit_check CHECK (((minor_unit >= 0) AND (minor_unit <= 4)))
);


ALTER TABLE public.supported_currencies OWNER TO ledgercore_owner;

--
-- Name: transfers; Type: TABLE; Schema: public; Owner: ledgercore_owner
--

CREATE TABLE public.transfers (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    reference character varying(40) NOT NULL,
    source_account_id uuid NOT NULL,
    destination_account_id uuid NOT NULL,
    currency character(3) NOT NULL,
    amount_minor bigint NOT NULL,
    status public.operation_status DEFAULT 'COMPLETED'::public.operation_status NOT NULL,
    ledger_transaction_id uuid NOT NULL,
    initiated_by_user_id uuid NOT NULL,
    narration character varying(140),
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    reversed_at timestamp with time zone,
    CONSTRAINT transfers_amount_positive_check CHECK ((amount_minor > 0)),
    CONSTRAINT transfers_distinct_accounts_check CHECK ((source_account_id <> destination_account_id)),
    CONSTRAINT transfers_reversed_at_check CHECK (((status = 'REVERSED'::public.operation_status) = (reversed_at IS NOT NULL)))
);


ALTER TABLE public.transfers OWNER TO ledgercore_owner;

--
-- Name: users; Type: TABLE; Schema: public; Owner: ledgercore_owner
--

CREATE TABLE public.users (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    email character varying(254) NOT NULL,
    password_hash text NOT NULL,
    role public.user_role DEFAULT 'CUSTOMER'::public.user_role NOT NULL,
    status public.user_status DEFAULT 'ACTIVE'::public.user_status NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT users_email_lowercase_check CHECK (((email)::text = lower((email)::text))),
    CONSTRAINT users_password_argon2id_check CHECK ((password_hash ~~ '$argon2id$%'::text))
);


ALTER TABLE public.users OWNER TO ledgercore_owner;

--
-- Name: _prisma_migrations _prisma_migrations_pkey; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public._prisma_migrations
    ADD CONSTRAINT _prisma_migrations_pkey PRIMARY KEY (id);


--
-- Name: account_balances account_balances_account_id_currency_key; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.account_balances
    ADD CONSTRAINT account_balances_account_id_currency_key UNIQUE (account_id, currency);


--
-- Name: account_balances account_balances_pkey; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.account_balances
    ADD CONSTRAINT account_balances_pkey PRIMARY KEY (account_id);


--
-- Name: accounts accounts_account_number_key; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.accounts
    ADD CONSTRAINT accounts_account_number_key UNIQUE (account_number);


--
-- Name: accounts accounts_id_currency_key; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.accounts
    ADD CONSTRAINT accounts_id_currency_key UNIQUE (id, currency);


--
-- Name: accounts accounts_pkey; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.accounts
    ADD CONSTRAINT accounts_pkey PRIMARY KEY (id);


--
-- Name: audit_logs audit_logs_pkey; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.audit_logs
    ADD CONSTRAINT audit_logs_pkey PRIMARY KEY (id);


--
-- Name: funding_operations funding_operations_ledger_transaction_id_key; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.funding_operations
    ADD CONSTRAINT funding_operations_ledger_transaction_id_key UNIQUE (ledger_transaction_id);


--
-- Name: funding_operations funding_operations_pkey; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.funding_operations
    ADD CONSTRAINT funding_operations_pkey PRIMARY KEY (id);


--
-- Name: funding_operations funding_operations_provider_external_reference_key; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.funding_operations
    ADD CONSTRAINT funding_operations_provider_external_reference_key UNIQUE (provider, external_reference);


--
-- Name: idempotency_keys idempotency_keys_pkey; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.idempotency_keys
    ADD CONSTRAINT idempotency_keys_pkey PRIMARY KEY (id);


--
-- Name: idempotency_keys idempotency_keys_user_id_operation_idempotency_key_key; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.idempotency_keys
    ADD CONSTRAINT idempotency_keys_user_id_operation_idempotency_key_key UNIQUE (user_id, operation, idempotency_key);


--
-- Name: ledger_accounts ledger_accounts_account_id_key; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.ledger_accounts
    ADD CONSTRAINT ledger_accounts_account_id_key UNIQUE (account_id);


--
-- Name: ledger_accounts ledger_accounts_code_key; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.ledger_accounts
    ADD CONSTRAINT ledger_accounts_code_key UNIQUE (code);


--
-- Name: ledger_accounts ledger_accounts_id_currency_key; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.ledger_accounts
    ADD CONSTRAINT ledger_accounts_id_currency_key UNIQUE (id, currency);


--
-- Name: ledger_accounts ledger_accounts_pkey; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.ledger_accounts
    ADD CONSTRAINT ledger_accounts_pkey PRIMARY KEY (id);


--
-- Name: ledger_entries ledger_entries_ledger_transaction_id_entry_no_key; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.ledger_entries
    ADD CONSTRAINT ledger_entries_ledger_transaction_id_entry_no_key UNIQUE (ledger_transaction_id, entry_no);


--
-- Name: ledger_entries ledger_entries_ledger_transaction_id_ledger_account_id_key; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.ledger_entries
    ADD CONSTRAINT ledger_entries_ledger_transaction_id_ledger_account_id_key UNIQUE (ledger_transaction_id, ledger_account_id);


--
-- Name: ledger_entries ledger_entries_pkey; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.ledger_entries
    ADD CONSTRAINT ledger_entries_pkey PRIMARY KEY (id);


--
-- Name: ledger_transactions ledger_transactions_id_currency_key; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.ledger_transactions
    ADD CONSTRAINT ledger_transactions_id_currency_key UNIQUE (id, currency);


--
-- Name: ledger_transactions ledger_transactions_pkey; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.ledger_transactions
    ADD CONSTRAINT ledger_transactions_pkey PRIMARY KEY (id);


--
-- Name: ledger_transactions ledger_transactions_reverses_transaction_id_key; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.ledger_transactions
    ADD CONSTRAINT ledger_transactions_reverses_transaction_id_key UNIQUE (reverses_transaction_id);


--
-- Name: reconciliation_batches reconciliation_batches_pkey; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.reconciliation_batches
    ADD CONSTRAINT reconciliation_batches_pkey PRIMARY KEY (id);


--
-- Name: reconciliation_items reconciliation_items_batch_id_row_no_key; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.reconciliation_items
    ADD CONSTRAINT reconciliation_items_batch_id_row_no_key UNIQUE (batch_id, row_no);


--
-- Name: reconciliation_items reconciliation_items_pkey; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.reconciliation_items
    ADD CONSTRAINT reconciliation_items_pkey PRIMARY KEY (id);


--
-- Name: refresh_tokens refresh_tokens_pkey; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.refresh_tokens
    ADD CONSTRAINT refresh_tokens_pkey PRIMARY KEY (id);


--
-- Name: refresh_tokens refresh_tokens_replaced_by_id_key; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.refresh_tokens
    ADD CONSTRAINT refresh_tokens_replaced_by_id_key UNIQUE (replaced_by_id);


--
-- Name: refresh_tokens refresh_tokens_token_hash_key; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.refresh_tokens
    ADD CONSTRAINT refresh_tokens_token_hash_key UNIQUE (token_hash);


--
-- Name: supported_currencies supported_currencies_pkey; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.supported_currencies
    ADD CONSTRAINT supported_currencies_pkey PRIMARY KEY (code);


--
-- Name: transfers transfers_ledger_transaction_id_key; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.transfers
    ADD CONSTRAINT transfers_ledger_transaction_id_key UNIQUE (ledger_transaction_id);


--
-- Name: transfers transfers_pkey; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.transfers
    ADD CONSTRAINT transfers_pkey PRIMARY KEY (id);


--
-- Name: transfers transfers_reference_key; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.transfers
    ADD CONSTRAINT transfers_reference_key UNIQUE (reference);


--
-- Name: users users_email_key; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_email_key UNIQUE (email);


--
-- Name: users users_pkey; Type: CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);


--
-- Name: accounts_one_open_per_currency; Type: INDEX; Schema: public; Owner: ledgercore_owner
--

CREATE UNIQUE INDEX accounts_one_open_per_currency ON public.accounts USING btree (user_id, currency) WHERE (status <> 'CLOSED'::public.account_status);


--
-- Name: accounts_user_id_idx; Type: INDEX; Schema: public; Owner: ledgercore_owner
--

CREATE INDEX accounts_user_id_idx ON public.accounts USING btree (user_id);


--
-- Name: audit_logs_actor_id_created_at_idx; Type: INDEX; Schema: public; Owner: ledgercore_owner
--

CREATE INDEX audit_logs_actor_id_created_at_idx ON public.audit_logs USING btree (actor_id, created_at);


--
-- Name: audit_logs_created_at_idx; Type: INDEX; Schema: public; Owner: ledgercore_owner
--

CREATE INDEX audit_logs_created_at_idx ON public.audit_logs USING btree (created_at);


--
-- Name: audit_logs_resource_type_resource_id_created_at_idx; Type: INDEX; Schema: public; Owner: ledgercore_owner
--

CREATE INDEX audit_logs_resource_type_resource_id_created_at_idx ON public.audit_logs USING btree (resource_type, resource_id, created_at);


--
-- Name: funding_operations_account_id_created_at_idx; Type: INDEX; Schema: public; Owner: ledgercore_owner
--

CREATE INDEX funding_operations_account_id_created_at_idx ON public.funding_operations USING btree (account_id, created_at);


--
-- Name: funding_operations_ledger_transaction_id_currency_key; Type: INDEX; Schema: public; Owner: ledgercore_owner
--

CREATE UNIQUE INDEX funding_operations_ledger_transaction_id_currency_key ON public.funding_operations USING btree (ledger_transaction_id, currency);


--
-- Name: funding_operations_provider_created_at_idx; Type: INDEX; Schema: public; Owner: ledgercore_owner
--

CREATE INDEX funding_operations_provider_created_at_idx ON public.funding_operations USING btree (provider, created_at);


--
-- Name: idempotency_keys_expires_at_idx; Type: INDEX; Schema: public; Owner: ledgercore_owner
--

CREATE INDEX idempotency_keys_expires_at_idx ON public.idempotency_keys USING btree (expires_at);


--
-- Name: ledger_accounts_account_id_currency_key; Type: INDEX; Schema: public; Owner: ledgercore_owner
--

CREATE UNIQUE INDEX ledger_accounts_account_id_currency_key ON public.ledger_accounts USING btree (account_id, currency);


--
-- Name: ledger_accounts_one_clearing_per_currency_uidx; Type: INDEX; Schema: public; Owner: ledgercore_owner
--

CREATE UNIQUE INDEX ledger_accounts_one_clearing_per_currency_uidx ON public.ledger_accounts USING btree (currency) WHERE (kind = 'SETTLEMENT_CLEARING'::public.ledger_account_kind);


--
-- Name: ledger_entries_ledger_account_id_created_at_id_idx; Type: INDEX; Schema: public; Owner: ledgercore_owner
--

CREATE INDEX ledger_entries_ledger_account_id_created_at_id_idx ON public.ledger_entries USING btree (ledger_account_id, created_at, id);


--
-- Name: ledger_transactions_posted_at_idx; Type: INDEX; Schema: public; Owner: ledgercore_owner
--

CREATE INDEX ledger_transactions_posted_at_idx ON public.ledger_transactions USING btree (posted_at);


--
-- Name: ledger_transactions_reverses_transaction_id_currency_key; Type: INDEX; Schema: public; Owner: ledgercore_owner
--

CREATE UNIQUE INDEX ledger_transactions_reverses_transaction_id_currency_key ON public.ledger_transactions USING btree (reverses_transaction_id, currency);


--
-- Name: reconciliation_batches_provider_file_uidx; Type: INDEX; Schema: public; Owner: ledgercore_owner
--

CREATE UNIQUE INDEX reconciliation_batches_provider_file_uidx ON public.reconciliation_batches USING btree (provider, file_sha256) WHERE (status <> 'REJECTED'::public.batch_status);


--
-- Name: reconciliation_batches_status_lease_expires_at_idx; Type: INDEX; Schema: public; Owner: ledgercore_owner
--

CREATE INDEX reconciliation_batches_status_lease_expires_at_idx ON public.reconciliation_batches USING btree (status, lease_expires_at);


--
-- Name: reconciliation_items_batch_id_match_status_idx; Type: INDEX; Schema: public; Owner: ledgercore_owner
--

CREATE INDEX reconciliation_items_batch_id_match_status_idx ON public.reconciliation_items USING btree (batch_id, match_status);


--
-- Name: reconciliation_items_missing_external_uidx; Type: INDEX; Schema: public; Owner: ledgercore_owner
--

CREATE UNIQUE INDEX reconciliation_items_missing_external_uidx ON public.reconciliation_items USING btree (batch_id, matched_ledger_transaction_id) WHERE (match_status = 'MISSING_EXTERNAL'::public.match_status);


--
-- Name: reconciliation_items_one_match_per_tx_uidx; Type: INDEX; Schema: public; Owner: ledgercore_owner
--

CREATE UNIQUE INDEX reconciliation_items_one_match_per_tx_uidx ON public.reconciliation_items USING btree (matched_ledger_transaction_id) WHERE (match_status = 'MATCHED'::public.match_status);


--
-- Name: refresh_tokens_expires_at_idx; Type: INDEX; Schema: public; Owner: ledgercore_owner
--

CREATE INDEX refresh_tokens_expires_at_idx ON public.refresh_tokens USING btree (expires_at);


--
-- Name: refresh_tokens_one_live_per_family_uidx; Type: INDEX; Schema: public; Owner: ledgercore_owner
--

CREATE UNIQUE INDEX refresh_tokens_one_live_per_family_uidx ON public.refresh_tokens USING btree (family_id) WHERE ((used_at IS NULL) AND (revoked_at IS NULL));


--
-- Name: refresh_tokens_user_id_idx; Type: INDEX; Schema: public; Owner: ledgercore_owner
--

CREATE INDEX refresh_tokens_user_id_idx ON public.refresh_tokens USING btree (user_id);


--
-- Name: transfers_destination_account_id_created_at_idx; Type: INDEX; Schema: public; Owner: ledgercore_owner
--

CREATE INDEX transfers_destination_account_id_created_at_idx ON public.transfers USING btree (destination_account_id, created_at);


--
-- Name: transfers_ledger_transaction_id_currency_key; Type: INDEX; Schema: public; Owner: ledgercore_owner
--

CREATE UNIQUE INDEX transfers_ledger_transaction_id_currency_key ON public.transfers USING btree (ledger_transaction_id, currency);


--
-- Name: transfers_source_account_id_created_at_idx; Type: INDEX; Schema: public; Owner: ledgercore_owner
--

CREATE INDEX transfers_source_account_id_created_at_idx ON public.transfers USING btree (source_account_id, created_at);


--
-- Name: account_balances account_balances_no_truncate; Type: TRIGGER; Schema: public; Owner: ledgercore_owner
--

CREATE TRIGGER account_balances_no_truncate BEFORE TRUNCATE ON public.account_balances FOR EACH STATEMENT EXECUTE FUNCTION public.reject_mutation();

ALTER TABLE public.account_balances ENABLE ALWAYS TRIGGER account_balances_no_truncate;


--
-- Name: accounts accounts_guard; Type: TRIGGER; Schema: public; Owner: ledgercore_owner
--

CREATE TRIGGER accounts_guard BEFORE UPDATE ON public.accounts FOR EACH ROW EXECUTE FUNCTION public.guard_account_update();

ALTER TABLE public.accounts ENABLE ALWAYS TRIGGER accounts_guard;


--
-- Name: accounts accounts_provision; Type: TRIGGER; Schema: public; Owner: ledgercore_owner
--

CREATE TRIGGER accounts_provision AFTER INSERT ON public.accounts FOR EACH ROW EXECUTE FUNCTION public.provision_account();

ALTER TABLE public.accounts ENABLE ALWAYS TRIGGER accounts_provision;


--
-- Name: audit_logs audit_logs_actor_guard; Type: TRIGGER; Schema: public; Owner: ledgercore_owner
--

CREATE TRIGGER audit_logs_actor_guard BEFORE INSERT ON public.audit_logs FOR EACH ROW EXECUTE FUNCTION public.guard_audit_actor();

ALTER TABLE public.audit_logs ENABLE ALWAYS TRIGGER audit_logs_actor_guard;


--
-- Name: audit_logs audit_logs_immutable; Type: TRIGGER; Schema: public; Owner: ledgercore_owner
--

CREATE TRIGGER audit_logs_immutable BEFORE DELETE OR UPDATE ON public.audit_logs FOR EACH ROW EXECUTE FUNCTION public.reject_mutation();

ALTER TABLE public.audit_logs ENABLE ALWAYS TRIGGER audit_logs_immutable;


--
-- Name: audit_logs audit_logs_no_truncate; Type: TRIGGER; Schema: public; Owner: ledgercore_owner
--

CREATE TRIGGER audit_logs_no_truncate BEFORE TRUNCATE ON public.audit_logs FOR EACH STATEMENT EXECUTE FUNCTION public.reject_mutation();

ALTER TABLE public.audit_logs ENABLE ALWAYS TRIGGER audit_logs_no_truncate;


--
-- Name: funding_operations funding_operations_guard; Type: TRIGGER; Schema: public; Owner: ledgercore_owner
--

CREATE TRIGGER funding_operations_guard BEFORE DELETE OR UPDATE ON public.funding_operations FOR EACH ROW EXECUTE FUNCTION public.guard_operation_update();

ALTER TABLE public.funding_operations ENABLE ALWAYS TRIGGER funding_operations_guard;


--
-- Name: funding_operations funding_operations_no_truncate; Type: TRIGGER; Schema: public; Owner: ledgercore_owner
--

CREATE TRIGGER funding_operations_no_truncate BEFORE TRUNCATE ON public.funding_operations FOR EACH STATEMENT EXECUTE FUNCTION public.reject_mutation();

ALTER TABLE public.funding_operations ENABLE ALWAYS TRIGGER funding_operations_no_truncate;


--
-- Name: funding_operations funding_operations_reversal_verify; Type: TRIGGER; Schema: public; Owner: ledgercore_owner
--

CREATE CONSTRAINT TRIGGER funding_operations_reversal_verify AFTER INSERT OR UPDATE ON public.funding_operations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.assert_reversal_exists();

ALTER TABLE public.funding_operations ENABLE ALWAYS TRIGGER funding_operations_reversal_verify;


--
-- Name: funding_operations funding_operations_verify; Type: TRIGGER; Schema: public; Owner: ledgercore_owner
--

CREATE CONSTRAINT TRIGGER funding_operations_verify AFTER INSERT ON public.funding_operations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.trg_assert_from_child();

ALTER TABLE public.funding_operations ENABLE ALWAYS TRIGGER funding_operations_verify;


--
-- Name: idempotency_keys idempotency_keys_complete; Type: TRIGGER; Schema: public; Owner: ledgercore_owner
--

CREATE CONSTRAINT TRIGGER idempotency_keys_complete AFTER INSERT ON public.idempotency_keys DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.assert_idempotency_complete();

ALTER TABLE public.idempotency_keys ENABLE ALWAYS TRIGGER idempotency_keys_complete;


--
-- Name: idempotency_keys idempotency_keys_guard; Type: TRIGGER; Schema: public; Owner: ledgercore_owner
--

CREATE TRIGGER idempotency_keys_guard BEFORE DELETE OR UPDATE ON public.idempotency_keys FOR EACH ROW EXECUTE FUNCTION public.guard_idempotency();

ALTER TABLE public.idempotency_keys ENABLE ALWAYS TRIGGER idempotency_keys_guard;


--
-- Name: idempotency_keys idempotency_keys_no_truncate; Type: TRIGGER; Schema: public; Owner: ledgercore_owner
--

CREATE TRIGGER idempotency_keys_no_truncate BEFORE TRUNCATE ON public.idempotency_keys FOR EACH STATEMENT EXECUTE FUNCTION public.reject_mutation();

ALTER TABLE public.idempotency_keys ENABLE ALWAYS TRIGGER idempotency_keys_no_truncate;


--
-- Name: ledger_accounts ledger_accounts_immutable; Type: TRIGGER; Schema: public; Owner: ledgercore_owner
--

CREATE TRIGGER ledger_accounts_immutable BEFORE DELETE OR UPDATE ON public.ledger_accounts FOR EACH ROW EXECUTE FUNCTION public.reject_mutation();

ALTER TABLE public.ledger_accounts ENABLE ALWAYS TRIGGER ledger_accounts_immutable;


--
-- Name: ledger_entries ledger_entries_apply_balance; Type: TRIGGER; Schema: public; Owner: ledgercore_owner
--

CREATE TRIGGER ledger_entries_apply_balance AFTER INSERT ON public.ledger_entries FOR EACH ROW EXECUTE FUNCTION public.apply_entry_to_balance();

ALTER TABLE public.ledger_entries ENABLE ALWAYS TRIGGER ledger_entries_apply_balance;


--
-- Name: ledger_entries ledger_entries_immutable; Type: TRIGGER; Schema: public; Owner: ledgercore_owner
--

CREATE TRIGGER ledger_entries_immutable BEFORE DELETE OR UPDATE ON public.ledger_entries FOR EACH ROW EXECUTE FUNCTION public.reject_mutation();

ALTER TABLE public.ledger_entries ENABLE ALWAYS TRIGGER ledger_entries_immutable;


--
-- Name: ledger_entries ledger_entries_no_truncate; Type: TRIGGER; Schema: public; Owner: ledgercore_owner
--

CREATE TRIGGER ledger_entries_no_truncate BEFORE TRUNCATE ON public.ledger_entries FOR EACH STATEMENT EXECUTE FUNCTION public.reject_mutation();

ALTER TABLE public.ledger_entries ENABLE ALWAYS TRIGGER ledger_entries_no_truncate;


--
-- Name: ledger_entries ledger_entries_verify; Type: TRIGGER; Schema: public; Owner: ledgercore_owner
--

CREATE CONSTRAINT TRIGGER ledger_entries_verify AFTER INSERT ON public.ledger_entries DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.trg_assert_from_child();

ALTER TABLE public.ledger_entries ENABLE ALWAYS TRIGGER ledger_entries_verify;


--
-- Name: ledger_transactions ledger_transactions_immutable; Type: TRIGGER; Schema: public; Owner: ledgercore_owner
--

CREATE TRIGGER ledger_transactions_immutable BEFORE DELETE OR UPDATE ON public.ledger_transactions FOR EACH ROW EXECUTE FUNCTION public.reject_mutation();

ALTER TABLE public.ledger_transactions ENABLE ALWAYS TRIGGER ledger_transactions_immutable;


--
-- Name: ledger_transactions ledger_transactions_no_truncate; Type: TRIGGER; Schema: public; Owner: ledgercore_owner
--

CREATE TRIGGER ledger_transactions_no_truncate BEFORE TRUNCATE ON public.ledger_transactions FOR EACH STATEMENT EXECUTE FUNCTION public.reject_mutation();

ALTER TABLE public.ledger_transactions ENABLE ALWAYS TRIGGER ledger_transactions_no_truncate;


--
-- Name: ledger_transactions ledger_transactions_verify; Type: TRIGGER; Schema: public; Owner: ledgercore_owner
--

CREATE CONSTRAINT TRIGGER ledger_transactions_verify AFTER INSERT ON public.ledger_transactions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.trg_assert_from_transaction();

ALTER TABLE public.ledger_transactions ENABLE ALWAYS TRIGGER ledger_transactions_verify;


--
-- Name: supported_currencies supported_currencies_clearing; Type: TRIGGER; Schema: public; Owner: ledgercore_owner
--

CREATE TRIGGER supported_currencies_clearing AFTER INSERT ON public.supported_currencies FOR EACH ROW EXECUTE FUNCTION public.create_clearing_account();

ALTER TABLE public.supported_currencies ENABLE ALWAYS TRIGGER supported_currencies_clearing;


--
-- Name: supported_currencies supported_currencies_guard; Type: TRIGGER; Schema: public; Owner: ledgercore_owner
--

CREATE TRIGGER supported_currencies_guard BEFORE UPDATE ON public.supported_currencies FOR EACH ROW EXECUTE FUNCTION public.guard_currency_update();

ALTER TABLE public.supported_currencies ENABLE ALWAYS TRIGGER supported_currencies_guard;


--
-- Name: transfers transfers_guard; Type: TRIGGER; Schema: public; Owner: ledgercore_owner
--

CREATE TRIGGER transfers_guard BEFORE DELETE OR UPDATE ON public.transfers FOR EACH ROW EXECUTE FUNCTION public.guard_operation_update();

ALTER TABLE public.transfers ENABLE ALWAYS TRIGGER transfers_guard;


--
-- Name: transfers transfers_no_truncate; Type: TRIGGER; Schema: public; Owner: ledgercore_owner
--

CREATE TRIGGER transfers_no_truncate BEFORE TRUNCATE ON public.transfers FOR EACH STATEMENT EXECUTE FUNCTION public.reject_mutation();

ALTER TABLE public.transfers ENABLE ALWAYS TRIGGER transfers_no_truncate;


--
-- Name: transfers transfers_reversal_verify; Type: TRIGGER; Schema: public; Owner: ledgercore_owner
--

CREATE CONSTRAINT TRIGGER transfers_reversal_verify AFTER INSERT OR UPDATE ON public.transfers DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.assert_reversal_exists();

ALTER TABLE public.transfers ENABLE ALWAYS TRIGGER transfers_reversal_verify;


--
-- Name: transfers transfers_verify; Type: TRIGGER; Schema: public; Owner: ledgercore_owner
--

CREATE CONSTRAINT TRIGGER transfers_verify AFTER INSERT ON public.transfers DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.trg_assert_from_child();

ALTER TABLE public.transfers ENABLE ALWAYS TRIGGER transfers_verify;


--
-- Name: account_balances account_balances_account_id_currency_fkey; Type: FK CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.account_balances
    ADD CONSTRAINT account_balances_account_id_currency_fkey FOREIGN KEY (account_id, currency) REFERENCES public.accounts(id, currency) ON UPDATE RESTRICT ON DELETE RESTRICT;


--
-- Name: accounts accounts_currency_fkey; Type: FK CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.accounts
    ADD CONSTRAINT accounts_currency_fkey FOREIGN KEY (currency) REFERENCES public.supported_currencies(code) ON UPDATE RESTRICT ON DELETE RESTRICT;


--
-- Name: accounts accounts_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.accounts
    ADD CONSTRAINT accounts_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON UPDATE RESTRICT ON DELETE RESTRICT;


--
-- Name: funding_operations funding_operations_account_id_currency_fkey; Type: FK CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.funding_operations
    ADD CONSTRAINT funding_operations_account_id_currency_fkey FOREIGN KEY (account_id, currency) REFERENCES public.accounts(id, currency) ON UPDATE RESTRICT ON DELETE RESTRICT;


--
-- Name: funding_operations funding_operations_initiated_by_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.funding_operations
    ADD CONSTRAINT funding_operations_initiated_by_user_id_fkey FOREIGN KEY (initiated_by_user_id) REFERENCES public.users(id) ON UPDATE RESTRICT ON DELETE RESTRICT;


--
-- Name: funding_operations funding_operations_ledger_transaction_id_currency_fkey; Type: FK CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.funding_operations
    ADD CONSTRAINT funding_operations_ledger_transaction_id_currency_fkey FOREIGN KEY (ledger_transaction_id, currency) REFERENCES public.ledger_transactions(id, currency) ON UPDATE RESTRICT ON DELETE RESTRICT;


--
-- Name: idempotency_keys idempotency_keys_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.idempotency_keys
    ADD CONSTRAINT idempotency_keys_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON UPDATE RESTRICT ON DELETE RESTRICT;


--
-- Name: ledger_accounts ledger_accounts_account_id_currency_fkey; Type: FK CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.ledger_accounts
    ADD CONSTRAINT ledger_accounts_account_id_currency_fkey FOREIGN KEY (account_id, currency) REFERENCES public.accounts(id, currency) ON UPDATE RESTRICT ON DELETE RESTRICT;


--
-- Name: ledger_accounts ledger_accounts_currency_fkey; Type: FK CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.ledger_accounts
    ADD CONSTRAINT ledger_accounts_currency_fkey FOREIGN KEY (currency) REFERENCES public.supported_currencies(code) ON UPDATE RESTRICT ON DELETE RESTRICT;


--
-- Name: ledger_entries ledger_entries_ledger_account_id_currency_fkey; Type: FK CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.ledger_entries
    ADD CONSTRAINT ledger_entries_ledger_account_id_currency_fkey FOREIGN KEY (ledger_account_id, currency) REFERENCES public.ledger_accounts(id, currency) ON UPDATE RESTRICT ON DELETE RESTRICT;


--
-- Name: ledger_entries ledger_entries_ledger_transaction_id_currency_fkey; Type: FK CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.ledger_entries
    ADD CONSTRAINT ledger_entries_ledger_transaction_id_currency_fkey FOREIGN KEY (ledger_transaction_id, currency) REFERENCES public.ledger_transactions(id, currency) ON UPDATE RESTRICT ON DELETE RESTRICT;


--
-- Name: ledger_transactions ledger_transactions_currency_fkey; Type: FK CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.ledger_transactions
    ADD CONSTRAINT ledger_transactions_currency_fkey FOREIGN KEY (currency) REFERENCES public.supported_currencies(code) ON UPDATE RESTRICT ON DELETE RESTRICT;


--
-- Name: ledger_transactions ledger_transactions_reverses_transaction_id_currency_fkey; Type: FK CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.ledger_transactions
    ADD CONSTRAINT ledger_transactions_reverses_transaction_id_currency_fkey FOREIGN KEY (reverses_transaction_id, currency) REFERENCES public.ledger_transactions(id, currency) ON UPDATE RESTRICT ON DELETE RESTRICT;


--
-- Name: reconciliation_batches reconciliation_batches_created_by_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.reconciliation_batches
    ADD CONSTRAINT reconciliation_batches_created_by_user_id_fkey FOREIGN KEY (created_by_user_id) REFERENCES public.users(id) ON UPDATE RESTRICT ON DELETE RESTRICT;


--
-- Name: reconciliation_items reconciliation_items_batch_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.reconciliation_items
    ADD CONSTRAINT reconciliation_items_batch_id_fkey FOREIGN KEY (batch_id) REFERENCES public.reconciliation_batches(id) ON UPDATE RESTRICT ON DELETE RESTRICT;


--
-- Name: reconciliation_items reconciliation_items_matched_ledger_transaction_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.reconciliation_items
    ADD CONSTRAINT reconciliation_items_matched_ledger_transaction_id_fkey FOREIGN KEY (matched_ledger_transaction_id) REFERENCES public.ledger_transactions(id) ON UPDATE RESTRICT ON DELETE RESTRICT;


--
-- Name: refresh_tokens refresh_tokens_replaced_by_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.refresh_tokens
    ADD CONSTRAINT refresh_tokens_replaced_by_id_fkey FOREIGN KEY (replaced_by_id) REFERENCES public.refresh_tokens(id) ON UPDATE RESTRICT ON DELETE RESTRICT;


--
-- Name: refresh_tokens refresh_tokens_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.refresh_tokens
    ADD CONSTRAINT refresh_tokens_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON UPDATE RESTRICT ON DELETE RESTRICT;


--
-- Name: transfers transfers_destination_account_id_currency_fkey; Type: FK CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.transfers
    ADD CONSTRAINT transfers_destination_account_id_currency_fkey FOREIGN KEY (destination_account_id, currency) REFERENCES public.accounts(id, currency) ON UPDATE RESTRICT ON DELETE RESTRICT;


--
-- Name: transfers transfers_initiated_by_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.transfers
    ADD CONSTRAINT transfers_initiated_by_user_id_fkey FOREIGN KEY (initiated_by_user_id) REFERENCES public.users(id) ON UPDATE RESTRICT ON DELETE RESTRICT;


--
-- Name: transfers transfers_ledger_transaction_id_currency_fkey; Type: FK CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.transfers
    ADD CONSTRAINT transfers_ledger_transaction_id_currency_fkey FOREIGN KEY (ledger_transaction_id, currency) REFERENCES public.ledger_transactions(id, currency) ON UPDATE RESTRICT ON DELETE RESTRICT;


--
-- Name: transfers transfers_source_account_id_currency_fkey; Type: FK CONSTRAINT; Schema: public; Owner: ledgercore_owner
--

ALTER TABLE ONLY public.transfers
    ADD CONSTRAINT transfers_source_account_id_currency_fkey FOREIGN KEY (source_account_id, currency) REFERENCES public.accounts(id, currency) ON UPDATE RESTRICT ON DELETE RESTRICT;


--
-- Name: SCHEMA public; Type: ACL; Schema: -; Owner: pg_database_owner
--

REVOKE USAGE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO ledgercore_api;
GRANT USAGE ON SCHEMA public TO ledgercore_recon;


--
-- Name: FUNCTION apply_entry_to_balance(); Type: ACL; Schema: public; Owner: ledgercore_owner
--

REVOKE ALL ON FUNCTION public.apply_entry_to_balance() FROM PUBLIC;


--
-- Name: FUNCTION assert_idempotency_complete(); Type: ACL; Schema: public; Owner: ledgercore_owner
--

REVOKE ALL ON FUNCTION public.assert_idempotency_complete() FROM PUBLIC;


--
-- Name: FUNCTION assert_ledger_transaction(p_tx uuid); Type: ACL; Schema: public; Owner: ledgercore_owner
--

REVOKE ALL ON FUNCTION public.assert_ledger_transaction(p_tx uuid) FROM PUBLIC;


--
-- Name: FUNCTION assert_reversal_exists(); Type: ACL; Schema: public; Owner: ledgercore_owner
--

REVOKE ALL ON FUNCTION public.assert_reversal_exists() FROM PUBLIC;


--
-- Name: FUNCTION create_clearing_account(); Type: ACL; Schema: public; Owner: ledgercore_owner
--

REVOKE ALL ON FUNCTION public.create_clearing_account() FROM PUBLIC;


--
-- Name: FUNCTION guard_account_update(); Type: ACL; Schema: public; Owner: ledgercore_owner
--

REVOKE ALL ON FUNCTION public.guard_account_update() FROM PUBLIC;


--
-- Name: FUNCTION guard_audit_actor(); Type: ACL; Schema: public; Owner: ledgercore_owner
--

REVOKE ALL ON FUNCTION public.guard_audit_actor() FROM PUBLIC;


--
-- Name: FUNCTION guard_currency_update(); Type: ACL; Schema: public; Owner: ledgercore_owner
--

REVOKE ALL ON FUNCTION public.guard_currency_update() FROM PUBLIC;


--
-- Name: FUNCTION guard_idempotency(); Type: ACL; Schema: public; Owner: ledgercore_owner
--

REVOKE ALL ON FUNCTION public.guard_idempotency() FROM PUBLIC;


--
-- Name: FUNCTION guard_operation_update(); Type: ACL; Schema: public; Owner: ledgercore_owner
--

REVOKE ALL ON FUNCTION public.guard_operation_update() FROM PUBLIC;


--
-- Name: FUNCTION provision_account(); Type: ACL; Schema: public; Owner: ledgercore_owner
--

REVOKE ALL ON FUNCTION public.provision_account() FROM PUBLIC;


--
-- Name: FUNCTION reject_mutation(); Type: ACL; Schema: public; Owner: ledgercore_owner
--

REVOKE ALL ON FUNCTION public.reject_mutation() FROM PUBLIC;


--
-- Name: FUNCTION trg_assert_from_child(); Type: ACL; Schema: public; Owner: ledgercore_owner
--

REVOKE ALL ON FUNCTION public.trg_assert_from_child() FROM PUBLIC;


--
-- Name: FUNCTION trg_assert_from_transaction(); Type: ACL; Schema: public; Owner: ledgercore_owner
--

REVOKE ALL ON FUNCTION public.trg_assert_from_transaction() FROM PUBLIC;


--
-- Name: COLUMN _prisma_migrations.finished_at; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT SELECT(finished_at) ON TABLE public._prisma_migrations TO ledgercore_api;


--
-- Name: COLUMN _prisma_migrations.migration_name; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT SELECT(migration_name) ON TABLE public._prisma_migrations TO ledgercore_api;


--
-- Name: COLUMN _prisma_migrations.rolled_back_at; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT SELECT(rolled_back_at) ON TABLE public._prisma_migrations TO ledgercore_api;


--
-- Name: TABLE account_balances; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT SELECT ON TABLE public.account_balances TO ledgercore_api;
GRANT SELECT ON TABLE public.account_balances TO ledgercore_recon;


--
-- Name: COLUMN account_balances.updated_at; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT UPDATE(updated_at) ON TABLE public.account_balances TO ledgercore_api;


--
-- Name: TABLE accounts; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT SELECT ON TABLE public.accounts TO ledgercore_api;
GRANT SELECT ON TABLE public.accounts TO ledgercore_recon;


--
-- Name: COLUMN accounts.user_id; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(user_id) ON TABLE public.accounts TO ledgercore_api;


--
-- Name: COLUMN accounts.account_number; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(account_number) ON TABLE public.accounts TO ledgercore_api;


--
-- Name: COLUMN accounts.currency; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(currency) ON TABLE public.accounts TO ledgercore_api;


--
-- Name: COLUMN accounts.status; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT UPDATE(status) ON TABLE public.accounts TO ledgercore_api;


--
-- Name: COLUMN accounts.updated_at; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(updated_at),UPDATE(updated_at) ON TABLE public.accounts TO ledgercore_api;


--
-- Name: TABLE audit_logs; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT SELECT ON TABLE public.audit_logs TO ledgercore_api;


--
-- Name: COLUMN audit_logs.actor_type; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(actor_type) ON TABLE public.audit_logs TO ledgercore_api;


--
-- Name: COLUMN audit_logs.actor_id; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(actor_id) ON TABLE public.audit_logs TO ledgercore_api;


--
-- Name: COLUMN audit_logs.action; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(action) ON TABLE public.audit_logs TO ledgercore_api;


--
-- Name: COLUMN audit_logs.resource_type; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(resource_type) ON TABLE public.audit_logs TO ledgercore_api;


--
-- Name: COLUMN audit_logs.resource_id; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(resource_id) ON TABLE public.audit_logs TO ledgercore_api;


--
-- Name: COLUMN audit_logs.outcome; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(outcome) ON TABLE public.audit_logs TO ledgercore_api;


--
-- Name: COLUMN audit_logs.metadata; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(metadata) ON TABLE public.audit_logs TO ledgercore_api;


--
-- Name: COLUMN audit_logs.ip_address; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(ip_address) ON TABLE public.audit_logs TO ledgercore_api;


--
-- Name: COLUMN audit_logs.request_id; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(request_id) ON TABLE public.audit_logs TO ledgercore_api;


--
-- Name: TABLE funding_operations; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT SELECT ON TABLE public.funding_operations TO ledgercore_api;
GRANT SELECT ON TABLE public.funding_operations TO ledgercore_recon;


--
-- Name: COLUMN funding_operations.type; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(type) ON TABLE public.funding_operations TO ledgercore_api;


--
-- Name: COLUMN funding_operations.account_id; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(account_id) ON TABLE public.funding_operations TO ledgercore_api;


--
-- Name: COLUMN funding_operations.currency; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(currency) ON TABLE public.funding_operations TO ledgercore_api;


--
-- Name: COLUMN funding_operations.amount_minor; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(amount_minor) ON TABLE public.funding_operations TO ledgercore_api;


--
-- Name: COLUMN funding_operations.provider; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(provider) ON TABLE public.funding_operations TO ledgercore_api;


--
-- Name: COLUMN funding_operations.external_reference; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(external_reference) ON TABLE public.funding_operations TO ledgercore_api;


--
-- Name: COLUMN funding_operations.status; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT UPDATE(status) ON TABLE public.funding_operations TO ledgercore_api;


--
-- Name: COLUMN funding_operations.ledger_transaction_id; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(ledger_transaction_id) ON TABLE public.funding_operations TO ledgercore_api;


--
-- Name: COLUMN funding_operations.initiated_by_user_id; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(initiated_by_user_id) ON TABLE public.funding_operations TO ledgercore_api;


--
-- Name: COLUMN funding_operations.reversed_at; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT UPDATE(reversed_at) ON TABLE public.funding_operations TO ledgercore_api;


--
-- Name: TABLE idempotency_keys; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT SELECT ON TABLE public.idempotency_keys TO ledgercore_api;


--
-- Name: COLUMN idempotency_keys.user_id; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(user_id) ON TABLE public.idempotency_keys TO ledgercore_api;


--
-- Name: COLUMN idempotency_keys.operation; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(operation) ON TABLE public.idempotency_keys TO ledgercore_api;


--
-- Name: COLUMN idempotency_keys.idempotency_key; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(idempotency_key) ON TABLE public.idempotency_keys TO ledgercore_api;


--
-- Name: COLUMN idempotency_keys.request_hash; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(request_hash) ON TABLE public.idempotency_keys TO ledgercore_api;


--
-- Name: COLUMN idempotency_keys.response_status; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(response_status),UPDATE(response_status) ON TABLE public.idempotency_keys TO ledgercore_api;


--
-- Name: COLUMN idempotency_keys.response_body; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(response_body),UPDATE(response_body) ON TABLE public.idempotency_keys TO ledgercore_api;


--
-- Name: COLUMN idempotency_keys.resource_id; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(resource_id),UPDATE(resource_id) ON TABLE public.idempotency_keys TO ledgercore_api;


--
-- Name: COLUMN idempotency_keys.expires_at; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(expires_at) ON TABLE public.idempotency_keys TO ledgercore_api;


--
-- Name: TABLE ledger_accounts; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT SELECT ON TABLE public.ledger_accounts TO ledgercore_api;
GRANT SELECT ON TABLE public.ledger_accounts TO ledgercore_recon;


--
-- Name: TABLE ledger_entries; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT SELECT ON TABLE public.ledger_entries TO ledgercore_api;
GRANT SELECT ON TABLE public.ledger_entries TO ledgercore_recon;


--
-- Name: COLUMN ledger_entries.ledger_transaction_id; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(ledger_transaction_id) ON TABLE public.ledger_entries TO ledgercore_api;


--
-- Name: COLUMN ledger_entries.ledger_account_id; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(ledger_account_id) ON TABLE public.ledger_entries TO ledgercore_api;


--
-- Name: COLUMN ledger_entries.entry_no; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(entry_no) ON TABLE public.ledger_entries TO ledgercore_api;


--
-- Name: COLUMN ledger_entries.direction; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(direction) ON TABLE public.ledger_entries TO ledgercore_api;


--
-- Name: COLUMN ledger_entries.amount_minor; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(amount_minor) ON TABLE public.ledger_entries TO ledgercore_api;


--
-- Name: COLUMN ledger_entries.currency; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(currency) ON TABLE public.ledger_entries TO ledgercore_api;


--
-- Name: TABLE ledger_transactions; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT SELECT ON TABLE public.ledger_transactions TO ledgercore_api;
GRANT SELECT ON TABLE public.ledger_transactions TO ledgercore_recon;


--
-- Name: COLUMN ledger_transactions.type; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(type) ON TABLE public.ledger_transactions TO ledgercore_api;


--
-- Name: COLUMN ledger_transactions.currency; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(currency) ON TABLE public.ledger_transactions TO ledgercore_api;


--
-- Name: COLUMN ledger_transactions.entry_count; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(entry_count) ON TABLE public.ledger_transactions TO ledgercore_api;


--
-- Name: COLUMN ledger_transactions.reverses_transaction_id; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(reverses_transaction_id) ON TABLE public.ledger_transactions TO ledgercore_api;


--
-- Name: COLUMN ledger_transactions.description; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(description) ON TABLE public.ledger_transactions TO ledgercore_api;


--
-- Name: TABLE refresh_tokens; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT SELECT ON TABLE public.refresh_tokens TO ledgercore_api;


--
-- Name: COLUMN refresh_tokens.user_id; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(user_id) ON TABLE public.refresh_tokens TO ledgercore_api;


--
-- Name: COLUMN refresh_tokens.family_id; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(family_id) ON TABLE public.refresh_tokens TO ledgercore_api;


--
-- Name: COLUMN refresh_tokens.token_hash; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(token_hash) ON TABLE public.refresh_tokens TO ledgercore_api;


--
-- Name: COLUMN refresh_tokens.replaced_by_id; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT UPDATE(replaced_by_id) ON TABLE public.refresh_tokens TO ledgercore_api;


--
-- Name: COLUMN refresh_tokens.expires_at; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(expires_at) ON TABLE public.refresh_tokens TO ledgercore_api;


--
-- Name: COLUMN refresh_tokens.used_at; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT UPDATE(used_at) ON TABLE public.refresh_tokens TO ledgercore_api;


--
-- Name: COLUMN refresh_tokens.revoked_at; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT UPDATE(revoked_at) ON TABLE public.refresh_tokens TO ledgercore_api;


--
-- Name: COLUMN refresh_tokens.ip_address; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(ip_address) ON TABLE public.refresh_tokens TO ledgercore_api;


--
-- Name: COLUMN refresh_tokens.user_agent; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(user_agent) ON TABLE public.refresh_tokens TO ledgercore_api;


--
-- Name: TABLE supported_currencies; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT SELECT ON TABLE public.supported_currencies TO ledgercore_api;
GRANT SELECT ON TABLE public.supported_currencies TO ledgercore_recon;


--
-- Name: TABLE transfers; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT SELECT ON TABLE public.transfers TO ledgercore_api;
GRANT SELECT ON TABLE public.transfers TO ledgercore_recon;


--
-- Name: COLUMN transfers.reference; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(reference) ON TABLE public.transfers TO ledgercore_api;


--
-- Name: COLUMN transfers.source_account_id; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(source_account_id) ON TABLE public.transfers TO ledgercore_api;


--
-- Name: COLUMN transfers.destination_account_id; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(destination_account_id) ON TABLE public.transfers TO ledgercore_api;


--
-- Name: COLUMN transfers.currency; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(currency) ON TABLE public.transfers TO ledgercore_api;


--
-- Name: COLUMN transfers.amount_minor; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(amount_minor) ON TABLE public.transfers TO ledgercore_api;


--
-- Name: COLUMN transfers.status; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT UPDATE(status) ON TABLE public.transfers TO ledgercore_api;


--
-- Name: COLUMN transfers.ledger_transaction_id; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(ledger_transaction_id) ON TABLE public.transfers TO ledgercore_api;


--
-- Name: COLUMN transfers.initiated_by_user_id; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(initiated_by_user_id) ON TABLE public.transfers TO ledgercore_api;


--
-- Name: COLUMN transfers.narration; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(narration) ON TABLE public.transfers TO ledgercore_api;


--
-- Name: COLUMN transfers.reversed_at; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT UPDATE(reversed_at) ON TABLE public.transfers TO ledgercore_api;


--
-- Name: TABLE users; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT SELECT ON TABLE public.users TO ledgercore_api;


--
-- Name: COLUMN users.email; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(email),UPDATE(email) ON TABLE public.users TO ledgercore_api;


--
-- Name: COLUMN users.password_hash; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(password_hash),UPDATE(password_hash) ON TABLE public.users TO ledgercore_api;


--
-- Name: COLUMN users.updated_at; Type: ACL; Schema: public; Owner: ledgercore_owner
--

GRANT INSERT(updated_at),UPDATE(updated_at) ON TABLE public.users TO ledgercore_api;


--
-- Name: DEFAULT PRIVILEGES FOR FUNCTIONS; Type: DEFAULT ACL; Schema: -; Owner: ledgercore_owner
--

ALTER DEFAULT PRIVILEGES FOR ROLE ledgercore_owner REVOKE ALL ON FUNCTIONS FROM PUBLIC;


--
-- PostgreSQL database dump complete
--

\unrestrict ledgercore

