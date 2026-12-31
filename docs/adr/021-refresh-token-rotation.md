# ADR-021: Refresh token rotation and reuse

**Status:** Accepted, 30 December 2026.

## Context

Each refresh token works once. A used token that comes back can mean theft, a second browser tab, or a lost reply. The API cannot tell these apart from one request.

A test on PostgreSQL 18.7 with a simplified table showed that locking only the presented token is not enough. At `READ COMMITTED`, revoking a family waited for a running refresh and then missed the token it had just inserted. That token stayed live, with no error.

## Decision

- A used token gets `409` for 10 seconds, by the database's clock. Nothing is issued or revoked. After that, the whole family is revoked and the client gets `401`.
- Refresh, revoke, login, logout and disabling a user first lock the user row with `FOR NO KEY UPDATE`, then read the tokens.
- The transaction returns a result and commits; the `401` is thrown afterwards. The revocation and its audit row commit together, through `recordSuccess`.
- A new token keeps the expiry of the one it replaces.

## Alternatives

- **Revoke on every repeat.** Two tabs would log an honest user out.
- **Issue another token during the 10 seconds.** One token would have two successors, and a theft could go unnoticed.
- **Return the same successor again.** Kinder after a lost reply, but it adds a secret key that could reveal later tokens.
- **`FOR UPDATE`.** Transfers and other rows that refer to the user would wait.

## Consequences

- After a lost reply, the user logs in again, and the event is recorded as reuse.
- Clients that do not share cookies between requests must refresh one at a time.
- Everyone logs in at least every 30 days.
- If the audit row cannot be saved, the family is not revoked. The next attempt with the old token tries again.
- These transactions depend on `READ COMMITTED`.
