-- The single definition of the LedgerCore roles.
CREATE TEMP TABLE desired_role AS
SELECT rolname, can_login,
       format('%s NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT CONNECTION LIMIT -1',
              CASE WHEN can_login THEN 'LOGIN' ELSE 'NOLOGIN' END) AS attributes
FROM (VALUES
  -- No CREATEDB in any environment: only prisma migrate dev would need it, and it is not used.
  ('ledgercore_owner'::name, true),
  ('ledgercore_api',         true),
  -- No login until phase 14.
  ('ledgercore_recon',       false)
) AS role(rolname, can_login);
