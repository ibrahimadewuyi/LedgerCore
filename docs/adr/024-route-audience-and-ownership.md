# ADR-024: Route audiences and account ownership

**Status:** Accepted, 31 December 2026.

## Context

A forgotten role on a deposit route lets a customer credit themselves. A forgotten ownership check opens every account. Both compile, and the ledger still balances.

## Decision

- Every route is marked `@Public()`, `@CustomerOnly()` or `@AdminOnly()`. The API refuses to start if a route has no mark, and the guard refuses such a route too.
- A wrong role gets `403`.
- `requireOwned` loads an account by id, compares the owner and returns an `OwnedAccount`. Functions that move money from an account accept only that type.
- Someone else's account and a missing one get the same `404`. Both write a `DENIED` row, with the reason `NOT_OWNER` or `NOT_FOUND`.
- Admin routes need `ADMIN` in the token, and check role and status in the database in the guard. Admin writes check again inside the transaction, after their locks and without locking the user.

## Alternatives

- **Compare the owner in each service.** Correct until someone forgets it.
- **Filter by `user_id`.** Cannot tell whether the row belongs to someone else, so the attempt cannot be audited.
- **Row-level security.** The same problem, and every transaction must set the caller.
- **Lock the admin's row during a write.** Closes the last milliseconds, but disabling an admin would wait for their running requests.

## Consequences

- The start-up check proves that an audience was declared, not that it is right. A test lists every route.
- A write can still commit a few milliseconds after its admin was disabled.
- The type protects only functions that ask for it.
