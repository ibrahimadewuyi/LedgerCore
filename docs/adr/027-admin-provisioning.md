# ADR-027: Creating and removing admins

**Status:** Accepted, 31 December 2026.

## Context

Registration creates customers only, and the API's role may not change `users.role`. Admins may not transfer or withdraw, so money in an admin's own account would be stuck.

A test on PostgreSQL 18.7 showed that a lock taken only by the promotion does not stop the user from opening an account at the same time. That was also true with `FOR UPDATE`: the insert waited, then went ahead.

## Decision

- An operator runs `admin:grant` or `admin:revoke` for a registered user, as `ledgercore_owner`.
- Grant refuses a user who has any account.
- Grant and opening an account both lock the user row with `FOR NO KEY UPDATE`, then read the role.
- Both commands end the user's logins and write an audit row in the same transaction.

## Alternatives

- **Seed an admin in a migration.** The same credentials would be in every environment and in git.
- **Create one at start-up from settings.** The API would need the right to create admins, and a password would stay in its environment.

## Consequences

- Whoever holds the owner's password can create admins. They could already change every table.
- A person who needs both roles needs two users.
- Phase 5 must follow the locking rule.
