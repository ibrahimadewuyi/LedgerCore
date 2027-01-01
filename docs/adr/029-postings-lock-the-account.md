# ADR-029: Postings lock the account row exclusively

**Status:** Accepted, 1 January 2027. Changes the specification's locking. Applies from phase 6.

## Context

The specification lets each posting lock the account `FOR SHARE`, then its balance `FOR UPDATE`. A freeze needs the account row exclusively. Shared locks overlap, so on a busy account there is always a holder.

Measured on PostgreSQL 18.7 with simplified tables. Traffic stopped about 10.3 seconds after the freeze started:

| Postings at once | `FOR SHARE`: freeze | `FOR NO KEY UPDATE`: freeze | Postings per second, shared and exclusive |
|---|---|---|---|
| 1 | 42 ms | 37 ms | 136 and 134 |
| 3 | 10.4 s | 46 ms | 152 and 147 |
| 10 | 10.4 s | 100 ms | 154 and 147 |

With 3 or more, the freeze got in only when the traffic stopped. A `lock_timeout` of 3 seconds did not end the wait. In LedgerCore, `statement_timeout` is 10 seconds, so such a freeze should fail instead of waiting longer.

## Decision

Code that posts locks each customer account `FOR NO KEY UPDATE`, in ascending id order, and then the balances. Every change of status takes the same lock first.

## Alternatives

- **Keep `FOR SHARE`.** The account that most needs freezing is the one that cannot be frozen.
- **`FOR UPDATE`.** It also blocks the foreign key check of every row that refers to the account, for no benefit.

## Consequences

- Postings to one account take turns. They already did, because they lock the same balance row.
- The trigger keeps its `FOR SHARE`. A posting that forgets the lock can delay a freeze, but cannot commit after it.
- Phase 6 must test a freeze against at least 3 simultaneous streams of postings.
- The measurement is from one computer and is not a benchmark.
