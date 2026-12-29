# ADR-013: PostgreSQL 18.7

**Status:** Accepted, 29 December 2026. Closes OD-11.

## Context

The specification's checks ran on PostgreSQL 16.16. Support ends in November 2028 for 16, 2029 for 17, 2030 for 18 and 2031 for 19. Version 19 was released on 19 November 2026 and has no fix release yet.

## Decision

Use PostgreSQL 18.7 on laptops and in CI. Verify behaviour while the database is empty, because a major upgrade costs more once it holds a live ledger.

## Alternatives

- **16:** has the existing evidence, but the shortest support. That evidence can be reproduced on 18.
- **17:** no clear advantage over 18 here.
- **19:** longest support, but too new.

## Consequences

- Evidence from 16.16 does not carry over. Phase 1 re-runs the 31 database checks on 18.7, and later phases re-run the concurrency checks.
- `uuidv7()` is available but not adopted. Index performance, identifier generation and the creation time it reveals must be evaluated first.
