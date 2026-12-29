# ADR-017: Every trigger is enabled with ENABLE ALWAYS

**Status:** Accepted, 29 December 2026.

## Context

A session with `session_replication_role = 'replica'` skips ordinary triggers. That setting can be stored on a role that is not a superuser, and open connections keep it after the role is corrected. `ENABLE ALWAYS` makes a trigger run in such a session too.

Logical replication applies rows in `replica` mode, so a trigger that writes data must not run again on the copy.

Tests on PostgreSQL 18.7 with a simplified schema showed:

- **With only the refusing triggers set to `ALWAYS`,** a transfer of ₦80,000 from a balance of ₦50,000 was saved and no balance changed. The overdraft `CHECK` is on the balance row, and nothing updated that row.
- **With all triggers set to `ALWAYS`,** the same transfer was refused.
- **On a replicated copy,** a balance trigger set to `ALWAYS` counted an existing ₦10,000 transfer twice during the initial copy. An ordinary one gave the correct balances.

## Decision

- Set `ENABLE ALWAYS` on every trigger the migrations create in the main database.
- A test reads the catalogue and fails if any of our triggers is not set this way.
- On any logical replication copy, set the triggers that write data back to ordinary before the initial copy starts. Trigger settings belong to each database and are not replicated.

## Alternatives

- **Ordinary triggers.** Protection would depend on provisioning noticing the setting.
- **`ALWAYS` only on triggers that refuse.** This allows the overdraft shown above.

## Consequences

- Foreign keys are still not enforced in a `replica` session, because PostgreSQL uses internal triggers for them. After correcting the setting, the connection pool must still be restarted and checked, as described in the learning log.
- The table owner and superusers can still disable triggers.
- A copy that double-counts can look correct later, because the next replicated update overwrites the balance.
