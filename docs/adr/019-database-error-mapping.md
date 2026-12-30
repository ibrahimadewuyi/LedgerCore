# ADR-019: How database errors become responses

**Status:** Accepted, 30 December 2026.

## Context

In the baseline, `23514` can mean insufficient funds, a frozen or closed account, or a bug in our posting code. The first two are normal refusals; the third needs attention.

Tests with Prisma 7.10.1 on PostgreSQL 18.7 showed that Prisma keeps the SQLSTATE but drops the constraint name a trigger attaches. A built-in `CHECK` still has its name in the message. An error at `COMMIT` arrives as a different class. The error can also include `detail`, which holds the row's values.

## Decision

- Insufficient funds: `23514` plus the quoted constraint name in the message gives `422`.
- Frozen or closed account: the trigger raises our own SQLSTATE, `LC001`, which gives `422`.
- A lost or refused database connection gives `503`.
- Everything else gives `500` with the request id.
- `detail` is never logged or returned.

## Alternatives

- **Map by SQLSTATE alone.** A ledger bug would look like a customer with no money.
- **Map by constraint name alone.** Prisma drops it for errors raised by triggers.

## Consequences

- If Prisma changes its messages, an overdraft becomes a `500`, not a wrong `422`. A test on a real overdraft would fail first.
- New refusals raised by triggers need their own `LC` code.
