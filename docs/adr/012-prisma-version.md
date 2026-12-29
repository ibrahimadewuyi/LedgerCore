# ADR-012: Prisma 7.10.1

**Status:** Accepted, 29 December 2026. Closes OD-02.

## Context

LedgerCore needs a chosen isolation level, raw row-locking SQL, the PostgreSQL error code for retries, and migrations that carry triggers and grants. Prisma 8.0.1 was released on 22 December 2026. It documents a cleaner `sqlState` property, but the schema would need changes, and nothing in this project has been run on it.

## Decision

Use Prisma 7.10.1, pinned to the exact version. A financial system should favour demonstrated behaviour over recently introduced convenience.

## Proposed condition for reconsidering

Reconsider Prisma 8 when the constraint, concurrency and idempotency tests all pass on it unchanged, including `FOR UPDATE` locks and retry on `40001`. Upgrade well before Prisma 7 support ends on 22 June 2028.

## Consequences

- Raw-query serialization failures can appear as `P2010` with SQLSTATE `40001` inside, not as `P2034`. Error-code detection stays in one place.
- `prisma migrate` was not run for the specification, so phase 1 must prove it.
- `npm install prisma` without a version installs Prisma 8.
