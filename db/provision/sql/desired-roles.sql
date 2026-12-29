-- The single definition of the LedgerCore roles, and the difference between it and the server.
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

CREATE TEMP VIEW role_difference AS
SELECT format('%s: %s is %s, expected %s', rolname, attribute, actual, expected) AS description
FROM desired_role
JOIN pg_roles USING (rolname)
CROSS JOIN LATERAL (VALUES
  ('SUPERUSER',        rolsuper::text,       'false'),
  ('CREATEROLE',       rolcreaterole::text,  'false'),
  ('CREATEDB',         rolcreatedb::text,    can_createdb::text),
  ('REPLICATION',      rolreplication::text, 'false'),
  ('BYPASSRLS',        rolbypassrls::text,   'false'),
  ('LOGIN',            rolcanlogin::text,    can_login::text),
  ('INHERIT',          rolinherit::text,     'true'),
  ('CONNECTION LIMIT', rolconnlimit::text,   '-1'),
  ('VALID UNTIL',      coalesce(rolvaliduntil, 'infinity')::text, 'infinity')
) AS attribute(attribute, actual, expected)
WHERE actual <> expected
UNION ALL
-- No LedgerCore role is a member of any role, and none has members.
SELECT format('%s is a member of %s (granted by %s), expected no membership',
              member::regrole, roleid::regrole, grantor::regrole)
FROM pg_auth_members
WHERE member IN (SELECT oid FROM pg_roles JOIN desired_role USING (rolname))
   OR roleid IN (SELECT oid FROM pg_roles JOIN desired_role USING (rolname));
