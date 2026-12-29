-- Apply: correct everything Provision checks. Never touches a password.
\ir begin.sql
\ir desired-roles.sql
\ir differences.sql

DO $$
DECLARE
  missing text;
  manual text;
BEGIN
  SELECT string_agg(rolname, ', ' ORDER BY rolname) INTO missing
  FROM desired_role WHERE rolname NOT IN (SELECT rolname FROM pg_roles);
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'missing roles: %; run provision to create them', missing;
  END IF;

  SELECT string_agg('  - ' || description, E'\n' ORDER BY description) INTO manual
  FROM difference WHERE correction IS NULL;
  IF manual IS NOT NULL THEN
    RAISE EXCEPTION E'settings for all roles can affect other projects on this server, so an administrator must remove them with ALTER ROLE ALL RESET; nothing was changed:\n%', manual;
  END IF;
END
$$;

SELECT 'correcting ' || description FROM difference ORDER BY description;
SELECT DISTINCT correction FROM difference \gexec

DO $$
BEGIN
  IF EXISTS (SELECT FROM difference) THEN
    RAISE EXCEPTION 'some differences remain; nothing was changed';
  END IF;
END
$$;

COMMIT;
\echo apply: the server matches the definition
