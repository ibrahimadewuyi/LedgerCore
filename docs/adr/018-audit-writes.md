# ADR-018: How audit rows are written

**Status:** Accepted, 30 December 2026.

## Context

Money must never move without an audit row, and a refused action must leave one too. A success row has to commit with the money. A refusal row has to survive the rollback. Audit rows cannot be corrected later, so a false `SUCCESS` would be permanent.

A type check with Prisma 7.10.1 showed that the ordinary client is accepted wherever `Prisma.TransactionClient` is required. An audit row could then commit although the money rolled back.

## Decision

- `recordSuccess(tx, event)` writes on the caller's transaction. `tx` has a marked type that only `TransactionRunner` creates.
- `recordRefusal(event)` runs after the rollback, in its own transaction. It throws if a transaction is open.
- `$transaction` may be called only in `TransactionRunner`, enforced by lint.
- If the refusal's insert fails, the client still gets the original refusal. The full event is logged as an error; phase 17 adds the alert.

## Alternatives

- **Tell the client that the audit failed.** The refusal is still correct, and an error invites a retry.
- **Commit an "attempted" row first.** It survives a crash, but adds a commit to every operation.
- **One `record` method.** Using the wrong client would go unnoticed.

## Consequences

- A crash between the rollback and the insert loses the refusal record. This is accepted, because no money is involved.
- A type cast can still bypass the marker.
