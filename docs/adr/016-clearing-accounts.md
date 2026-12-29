# ADR-016: One clearing account per currency

**Status:** Accepted, 29 December 2026. Closes OD-10.

## Context

Every deposit and withdrawal has a clearing account on its other side. With one account per currency, a missing deposit and a missing withdrawal of the same size cancel out in the net balance. The question was whether to split the account by direction.

## Decision

- Keep one clearing account per currency.
- **Never reconcile on the net balance.** Reconciliation reports deposits and withdrawals separately, and compares each funding operation with the bank's records.

## Alternatives

- **Separate deposit and withdrawal accounts.** Opposite errors could not cancel out in a balance. However, grouping the shared account's entries by transaction type and direction gives the same totals, including for reversals. The withdrawal account would be an asset with a balance that keeps falling below zero, and the money expected at the bank would be the sum of two accounts.

## Consequences

- The baseline follows the specification.
- Any report on a clearing account must group by transaction type and direction. Phases 15 and 16 apply this.
- Reconsider the split when bank settlements are posted to the ledger or a second provider is added. Earlier entries would stay in the shared account, because entries are immutable.
