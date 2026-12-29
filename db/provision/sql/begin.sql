-- Shared start of every operation.
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'provisioning must run as a superuser; % is not one', current_user;
  END IF;
END
$$;

-- Sampling is decided when a transaction begins, so quiet-logging.sql would be too late for this one.
SET log_transaction_sample_rate = 0;

-- The lock and the later checks are separate statements under READ COMMITTED, so a run that waited
-- here sees what the previous run committed. READ WRITE overrides a stored read-only default, which
-- would otherwise stop Apply from removing that setting.
BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE;
SELECT pg_advisory_xact_lock(5011001) \g /dev/null
