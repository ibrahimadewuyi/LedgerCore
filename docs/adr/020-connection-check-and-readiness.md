# ADR-020: Connection check and readiness

**Status:** Accepted, 30 December 2026.

## Context

If the API connected as `ledgercore_owner`, everything would work and the grants would protect nothing. Stored settings are read at login, so connections in one pool can differ. A test with `pg` and Prisma on PostgreSQL 18.7 confirmed that a bad connection can be refused before any query uses it.

## Decision

- Every new connection must have `session_user` and `current_user` equal to `ledgercore_api`, and `session_replication_role` equal to `origin`.
- At start-up, a wrong role or setting stops the API. An unreachable database or a wrong password does not: the API starts, stays unready and keeps trying.
- While running, a bad connection is dropped and `ready` fails. The process does not exit, because requests on good connections are safe.
- `ready` also requires the API's own migration to be among those applied. The API gets `SELECT` on three columns of `_prisma_migrations` for this.
- `live` checks no dependencies. Redis being down is reported, but does not fail `ready`.

## Alternatives

- **Check only at start-up.** Later connections would go unchecked.
- **Require the newest migration to match exactly.** Every migration would take all old copies out of service.
- **Query the needed columns instead of the migration history.** This misses missing triggers and constraints.

## Consequences

- A migration must not break the version already running. Removing a column takes two releases.
- The check depends on the layout of Prisma's own table, so it is reviewed on each Prisma upgrade.
