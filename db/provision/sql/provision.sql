-- Provision: create missing roles and check everything else. Safe to repeat.
\ir begin.sql
\ir desired-roles.sql
\ir differences.sql

DO $$
DECLARE
  differences text;
BEGIN
  SELECT string_agg('  - ' || description, E'\n' ORDER BY description)
  INTO differences FROM difference;
  IF differences IS NOT NULL THEN
    RAISE EXCEPTION E'the server differs from the definition; nothing was changed:\n%', differences;
  END IF;
END
$$;

CREATE TEMP TABLE created_role AS
SELECT * FROM desired_role WHERE rolname NOT IN (SELECT rolname FROM pg_roles);

-- A first password is needed only for a login role created now. Send whether each variable is set,
-- not its value: password logging is not switched off yet.
\getenv owner_password LEDGERCORE_OWNER_PASSWORD
\getenv api_password LEDGERCORE_API_PASSWORD
CREATE TEMP TABLE first_password AS
SELECT * FROM (VALUES
  ('ledgercore_owner'::name, 'LEDGERCORE_OWNER_PASSWORD', :{?owner_password}),
  ('ledgercore_api',         'LEDGERCORE_API_PASSWORD',   :{?api_password})
) AS password(rolname, variable, is_set);

DO $$
DECLARE
  missing text;
BEGIN
  SELECT string_agg(format('%s is not set, and %s must be created', variable, rolname), E'\n')
  INTO missing
  FROM created_role LEFT JOIN first_password USING (rolname)
  WHERE can_login AND is_set IS NOT TRUE;
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION E'%\nnothing was changed', missing;
  END IF;
END
$$;

SELECT format('CREATE ROLE %I %s', rolname, attributes) FROM created_role \gexec

-- Baseline, set only together with the owner. Later runs check it above and never reset it.
SELECT EXISTS (SELECT FROM created_role WHERE rolname = 'ledgercore_owner') AS owner_created \gset
\if :owner_created
  ALTER DATABASE ledgercore OWNER TO ledgercore_owner;
  -- No IN SCHEMA: a per-schema default cannot remove the global right of PUBLIC.
  ALTER DEFAULT PRIVILEGES FOR ROLE ledgercore_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
\endif

\ir quiet-logging.sql
-- psql needs a value to substitute, even for a role that is not being created.
\if :{?owner_password} \else \set owner_password '' \endif
\if :{?api_password} \else \set api_password '' \endif
SELECT format('ALTER ROLE %I PASSWORD %L', rolname, password)
FROM created_role
JOIN (VALUES ('ledgercore_owner'::name, :'owner_password'),
             ('ledgercore_api',         :'api_password')) AS first(rolname, password) USING (rolname)
WHERE can_login \gexec

COMMIT;

SELECT 'created ' || rolname FROM created_role ORDER BY rolname;
\echo provision: roles and baseline are in place
