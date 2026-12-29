-- The single definition of the LedgerCore roles.
\getenv environment LEDGERCORE_ENV

CREATE TEMP TABLE desired_role AS
SELECT rolname, can_login, can_createdb,
       format('%s %s NOSUPERUSER NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT CONNECTION LIMIT -1',
              CASE WHEN can_login THEN 'LOGIN' ELSE 'NOLOGIN' END,
              CASE WHEN can_createdb THEN 'CREATEDB' ELSE 'NOCREATEDB' END) AS attributes
FROM (VALUES
  -- Prisma's shadow database needs CREATEDB, in development only.
  ('ledgercore_owner'::name, true,  :'environment' = 'development'),
  ('ledgercore_api',         true,  false),
  -- No login until phase 14.
  ('ledgercore_recon',       false, false)
) AS role(rolname, can_login, can_createdb);
