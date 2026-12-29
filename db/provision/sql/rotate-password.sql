-- Rotate password: change one role's password and nothing else.
\ir begin.sql
\ir quiet-logging.sql
\getenv role ROTATE_ROLE
\getenv new_password LEDGERCORE_NEW_PASSWORD

ALTER ROLE :"role" PASSWORD :'new_password';

COMMIT;
\echo rotate-password: changed the password of :role
