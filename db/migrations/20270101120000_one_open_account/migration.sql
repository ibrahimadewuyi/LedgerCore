-- One account per user and currency that is not closed. Design: docs/lld/accounts.md, section 4.
BEGIN;

-- A frozen account counts as open, so a freeze cannot be avoided by opening another. A closed one does not,
-- because closing is permanent.
CREATE UNIQUE INDEX accounts_one_open_per_currency ON accounts (user_id, currency) WHERE status <> 'CLOSED';

COMMIT;
