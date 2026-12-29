# ADR-015: Refuse a reversal when the recipient has spent the money

**Status:** Accepted, 29 December 2026. Closes OD-04.

## Context

A sends ₦80,000 to B by mistake, and B sends ₦70,000 of it to C. A full reversal must debit ₦80,000 from B, who has ₦10,000. Customer balances cannot go below zero, a reversal mirrors its original exactly, and each original can be reversed only once.

## Decision

- Refuse the whole reversal. No money moves, and the original transfer stays `COMPLETED`.
- Never take the money from C, who received it in a separate, valid transfer.
- Record the refusal in `audit_logs`. The row must commit even though the posting does not, so it cannot be written in a transaction that rolls back.

## Alternatives

- **Receivable account:** LedgerCore repays A in full and records what B owes. The books balance, but LedgerCore lends its own money and carries the loss if B never pays.
- **Partial reversal:** return the ₦10,000 that is left. The reversal would no longer mirror the original, so the database could not check it line by line.

## Consequences

- No schema change to the specification's design. A receivable account can be added later without changing existing ledger rows.
- LedgerCore does not track the debt. B owes A the full ₦80,000, and recovering it happens outside the system.
- A refusal does not protect what B has left. An admin can freeze the account first, because reversals are allowed on frozen accounts.
- The refused reversal can be tried again if B receives money later.
