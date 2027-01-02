# ADR-030: Admin writes and account status

**Status:** Accepted, 1 January 2027.

## Context

An admin write must lock its rows, then check the admin, then write, and leave an audit row in every case (ADR-018, ADR-024). Nothing prevents a service from checking too early or forgetting the `DENIED` row. Admins also repeat requests, and two admins can act on one account for different reasons.

## Decision

- Every admin write goes through `AdminWrites.run(caller, event, { lock, write })`. It runs `lock`, then `requireActiveAdmin`, then `write`, then records `SUCCESS`. After a refusal and rollback it records `DENIED`.
- `write` receives the `ActiveAdmin` and what `lock` returned. `lock` receives neither.
- Freeze, unfreeze and close require a reason. Every accepted request gets an audit row with the reason and `changed: true` or `false`.
- The admin's text is stored as `adminReason`. `reason` stays the code for a refusal, as in every other `DENIED` row.
- Repeating a change returns `200`. A frozen account cannot be closed; it must be unfrozen first. A closed account cannot be frozen or unfrozen.

## Alternatives

- **One function for the whole write.** The check could run only before it or after it, not between the locks and the write.
- **No audit row when nothing changes.** If two admins freeze for different reasons, the second is told `200` and leaves no trace.
- **Separate holds, all of which must be lifted.** Only this stops one admin from lifting another's hold, but it needs a new table and more rules.

## Consequences

- One admin can still lift another's freeze. The audit log shows it.
- A retry leaves a second row.
- Reasons cannot be deleted, so they must not contain personal data.
- Types cannot see into SQL. A write inside `lock`, or a lock inside `write`, must be found in review.
- "Not while frozen" is enforced by the API only. The database protects the money in any case.
