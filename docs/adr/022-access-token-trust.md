# ADR-022: How far an access token is trusted

**Status:** Accepted, 30 December 2026.

## Context

An access token is a signed JWT valid for 15 minutes. The API checks it without the database, so it still works after a logout, after the user is disabled, or after an admin loses the role.

## Decision

- Reading the caller's own data trusts the token.
- Moving money reads the user's status inside the money transaction, without a lock.
- Every admin action, including reads, checks status and role in the database.
- Every route needs a token unless it is marked public.

## Alternatives

- **Check the database on every request.** Each read would cost a query to close a gap of at most 15 minutes.
- **Lock the user row when moving money.** Payments would wait for refreshes. A transfer that read the status just before it changed counts as having come first, and breaks no rule about money.

## Consequences

- A stolen access token can read its owner's data for up to 15 minutes after the user is disabled.
- Phase 3 records these rules. The features that move money or serve admins must apply and test them.
