-- Everything on the server that differs from the definition. Provision lists it and stops; Apply
-- runs the correction next to each difference. Roles that do not exist yet are not differences.
CREATE TEMP VIEW existing_role AS
SELECT oid AS role_oid, desired_role.* FROM desired_role JOIN pg_roles USING (rolname);

CREATE TEMP VIEW attribute_difference AS
SELECT format('%s: %s is %s, expected %s', rolname, attribute, actual, expected) AS description,
       format('ALTER ROLE %I %s VALID UNTIL ''infinity''', rolname, attributes) AS correction
FROM existing_role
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
WHERE actual <> expected;

-- No LedgerCore role is a member of any role, and none has members.
CREATE TEMP VIEW membership_difference AS
SELECT format('%s is a member of %s (granted by %s), expected no membership',
              member::regrole, roleid::regrole, grantor::regrole) AS description,
       -- CASCADE also removes grants that depended on this one, so a later REVOKE may only warn.
       format('REVOKE %s FROM %s GRANTED BY %s CASCADE',
              roleid::regrole, member::regrole, grantor::regrole) AS correction
FROM pg_auth_members
WHERE member IN (SELECT role_oid FROM existing_role)
   OR roleid IN (SELECT role_oid FROM existing_role);

-- Stored settings apply at login, so one can disable triggers without changing any attribute.
-- In pg_db_role_setting, 0 means "every database" or "every role".
CREATE TEMP VIEW setting_difference AS
SELECT format('%s: stored setting %s, expected none',
              CASE
                WHEN setrole = 0 AND setdatabase = 0 THEN 'all roles'
                WHEN setrole = 0 THEN format('database %I', datname)
                WHEN setdatabase = 0 THEN setrole::regrole::text
                ELSE format('%s in database %I', setrole::regrole, datname)
              END, setting) AS description,
       CASE
         -- Can affect other projects on the server, so an administrator must remove it.
         WHEN setrole = 0 AND setdatabase = 0 THEN NULL
         WHEN setrole = 0 THEN format('ALTER DATABASE %I RESET ALL', datname)
         WHEN setdatabase = 0 THEN format('ALTER ROLE %s RESET ALL', setrole::regrole)
         ELSE format('ALTER ROLE %s IN DATABASE %I RESET ALL', setrole::regrole, datname)
       END AS correction
FROM pg_db_role_setting
LEFT JOIN pg_database ON pg_database.oid = setdatabase
CROSS JOIN LATERAL unnest(setconfig) AS setting
WHERE setrole IN (SELECT role_oid FROM existing_role)
   OR (setrole = 0 AND (setdatabase = 0 OR datname = current_database()));

CREATE TEMP VIEW owner_difference AS
SELECT format('database %I: owner is %s, expected ledgercore_owner',
              datname, datdba::regrole) AS description,
       format('ALTER DATABASE %I OWNER TO ledgercore_owner', datname) AS correction
FROM pg_database
WHERE datname = current_database()
  AND datdba <> (SELECT role_oid FROM existing_role WHERE rolname = 'ledgercore_owner');

-- Default privileges. A global row in pg_default_acl replaces the built-in defaults, and no row
-- means the built-in defaults apply. A per-schema row only adds to them, so none is expected.
CREATE TEMP VIEW default_privilege_difference AS
WITH object_type(code, builtin_code, name) AS (
  -- Sequences are 'S' in pg_default_acl but 's' in acldefault().
  VALUES ('r'::"char", 'r'::"char", 'TABLES'), ('S', 's', 'SEQUENCES'), ('f', 'f', 'FUNCTIONS'),
         ('T', 'T', 'TYPES'), ('n', 'n', 'SCHEMAS'), ('L', 'L', 'LARGE OBJECTS')
), builtin AS (
  SELECT role_oid, rolname, code, name, acldefault(builtin_code, role_oid) AS acl
  FROM existing_role CROSS JOIN object_type
), actual AS (
  SELECT role_oid, code, 0::oid AS namespace, grantee, privilege_type
  FROM builtin
  LEFT JOIN pg_default_acl
    ON defaclrole = role_oid AND defaclobjtype = code AND defaclnamespace = 0
  CROSS JOIN LATERAL aclexplode(coalesce(defaclacl, acl))
  UNION ALL
  SELECT defaclrole, defaclobjtype, defaclnamespace, grantee, privilege_type
  FROM pg_default_acl CROSS JOIN LATERAL aclexplode(defaclacl)
  WHERE defaclnamespace <> 0 AND defaclrole IN (SELECT role_oid FROM existing_role)
), expected AS (
  SELECT role_oid, code, 0::oid AS namespace, grantee, privilege_type
  FROM builtin CROSS JOIN LATERAL aclexplode(acl)
  -- The baseline: PUBLIC cannot execute the owner's new functions.
  WHERE NOT (rolname = 'ledgercore_owner' AND code = 'f' AND grantee = 0)
), difference AS (
  SELECT 'grant' AS kind, * FROM (SELECT * FROM actual EXCEPT SELECT * FROM expected) AS added
  UNION ALL
  SELECT 'withhold', * FROM (SELECT * FROM expected EXCEPT SELECT * FROM actual) AS removed
), named AS (
  SELECT kind, role_oid::regrole AS role, privilege_type, name AS object,
         CASE WHEN namespace <> 0 THEN format(' IN SCHEMA %s', namespace::regnamespace) END AS scope,
         CASE WHEN grantee = 0 THEN 'PUBLIC' ELSE grantee::regrole::text END AS grantee
  FROM difference JOIN object_type USING (code)
)
SELECT format('%s: default privileges%s %s %s ON %s %s %s, expected not to',
              role, scope, kind, privilege_type, object,
              CASE kind WHEN 'grant' THEN 'to' ELSE 'from' END, grantee) AS description,
       format('ALTER DEFAULT PRIVILEGES FOR ROLE %s%s %s %s ON %s %s %s',
              role, scope,
              CASE kind WHEN 'grant' THEN 'REVOKE' ELSE 'GRANT' END, privilege_type, object,
              CASE kind WHEN 'grant' THEN 'FROM' ELSE 'TO' END, grantee) AS correction
FROM named;

CREATE TEMP VIEW difference AS
SELECT * FROM attribute_difference
UNION ALL SELECT * FROM membership_difference
UNION ALL SELECT * FROM setting_difference
UNION ALL SELECT * FROM owner_difference
UNION ALL SELECT * FROM default_privilege_difference;
