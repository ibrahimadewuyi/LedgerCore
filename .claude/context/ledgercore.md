# LedgerCore in brief

Double-entry, idempotent financial transaction API.
NestJS + TypeScript + Prisma: REST API and the ONLY writer of money.
Go + pgx + sqlc: CSV ingestion and reconciliation; reads the ledger, never writes it.
PostgreSQL: source of truth. Redis: rate limits, short locks, cache; never an authority.

## Core tables
users, refresh_tokens, supported_currencies, accounts, account_balances, ledger_accounts,
ledger_transactions, ledger_entries, transfers, funding_operations, idempotency_keys,
audit_logs, reconciliation_batches, reconciliation_items

## Invariants
- Each posting has at least two lines; debits equal credits; amounts are positive.
- One currency per posting; no cross-currency or self transfers.
- Customer balances never go negative.
- Ledger entries are immutable; reversals are mirrored compensating postings.
- Money, audit row and idempotency result commit in one transaction.
- Balance projections (written by a DB trigger) equal the sum of entries.

## Open decisions (proposals only, mine to make)
- OD-01 isolation level. Design says SERIALIZABLE. A scratch test with 50 concurrent transfers from
  one account and 5 attempts gave up on 88 of 150; READ COMMITTED with ordered row locks: 0 of 150.
  Worst case on 2 cores, not a benchmark.
- OD-02 Prisma 7.10.1 (tested) or Prisma 8.
- OD-03 pending states, holds and a real payout rail (deferred).
- OD-04 reversal after the recipient spent the money (proposed: refuse).
- OD-05 which rejections are stored against an idempotency key (proposed: insufficient funds only).

## Traps already found
- Prisma 7 reported a serialization failure from a raw query as P2010 with SQLSTATE 40001, not P2034.
- SELECT ... FOR UPDATE needs UPDATE privilege on at least one column.

## Build order
`docs/roadmap.md` has the 19 phases, their status, when each open decision is due, and known spec gaps.
Decided 2026-12-26:
- Idempotency is built before any money endpoint (the spec had it after).
- The schema arrives as one full baseline migration.

Status: proposed design. No application code exists yet. Update this file when a decision changes.
