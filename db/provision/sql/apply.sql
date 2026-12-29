-- Apply: correct the attributes and memberships of existing roles. Never touches a password.
\ir begin.sql
\ir desired-roles.sql

DO $$
DECLARE
  missing text;
BEGIN
  SELECT string_agg(rolname, ', ' ORDER BY rolname) INTO missing
  FROM desired_role WHERE rolname NOT IN (SELECT rolname FROM pg_roles);
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'missing roles: %; run provision to create them', missing;
  END IF;
END
$$;

SELECT 'correcting ' || description FROM role_difference ORDER BY description;

SELECT format('ALTER ROLE %I %s VALID UNTIL ''infinity''', rolname, attributes)
FROM desired_role \gexec

-- CASCADE also removes grants that depended on this one, so a later REVOKE may only warn.
SELECT format('REVOKE %s FROM %s GRANTED BY %s CASCADE',
              roleid::regrole, member::regrole, grantor::regrole)
FROM pg_auth_members
WHERE member IN (SELECT rolname::regrole FROM desired_role)
   OR roleid IN (SELECT rolname::regrole FROM desired_role) \gexec

DO $$
BEGIN
  IF EXISTS (SELECT FROM role_difference) THEN
    RAISE EXCEPTION 'some differences remain; nothing was changed';
  END IF;
END
$$;

COMMIT;
\echo apply: roles match the definition
