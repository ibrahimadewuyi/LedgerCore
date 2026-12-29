-- Provision: create missing roles, check existing ones, set the baseline. Safe to repeat.
\ir begin.sql
\ir desired-roles.sql

DO $$
DECLARE
  differences text;
BEGIN
  SELECT string_agg('  - ' || description, E'\n' ORDER BY description)
  INTO differences FROM role_difference;
  IF differences IS NOT NULL THEN
    RAISE EXCEPTION E'existing roles differ from the definition; nothing was changed:\n%', differences;
  END IF;
END
$$;

CREATE TEMP TABLE created_role AS
SELECT * FROM desired_role WHERE rolname NOT IN (SELECT rolname FROM pg_roles);

SELECT format('CREATE ROLE %I %s', rolname, attributes) FROM created_role \gexec

-- Baseline. No IN SCHEMA: a per-schema default cannot remove the global right of PUBLIC.
ALTER DATABASE ledgercore OWNER TO ledgercore_owner;
ALTER DEFAULT PRIVILEGES FOR ROLE ledgercore_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- First passwords, only for the login roles created above.
\ir quiet-logging.sql
\getenv owner_password LEDGERCORE_OWNER_PASSWORD
\getenv api_password LEDGERCORE_API_PASSWORD
SELECT format('ALTER ROLE %I PASSWORD %L', rolname, password)
FROM created_role
JOIN (VALUES ('ledgercore_owner'::name, :'owner_password'),
             ('ledgercore_api',         :'api_password')) AS first(rolname, password) USING (rolname)
WHERE can_login \gexec

COMMIT;

SELECT 'created ' || rolname FROM created_role ORDER BY rolname;
\echo provision: roles and baseline are in place
