# ADR-014: Pending withdrawals are deferred

**Status:** Accepted, 29 December 2026. Closes OD-03.

## Context

A withdrawal posts to the ledger in one step. With a real bank, a payout request can time out and leave the outcome unknown for minutes or days. During that time the customer must not be able to spend the money, and a timeout must not be treated as a failure.

The specification's schema cannot represent this state: `funding_operations` requires a ledger posting and allows only `COMPLETED` or `REVERSED`.

## Decision

- Leave pending states out of the baseline. Funding is simulated, so no outcome is ever unknown.
- **Do not connect a real payout provider until pending withdrawals are built.**
- When they are built, use an in-transit posting:

| Event | Debit | Credit |
|---|---|---|
| Payout request is about to be sent | Customer | Payouts in transit |
| Bank confirms success | Payouts in transit | Settlement clearing |
| Bank confirms failure | Payouts in transit | Customer |

Only a confirmed outcome from the bank moves money out of transit; a timer never does.

## Alternatives

- **Hold on the customer's balance, with no posting until the bank confirms.** It also prevents the overspend. However, the ledger shows nothing while the money may already have left, and the held amount is a second money figure that ledger entries cannot verify. It suits card authorisations, where the final amount may change.
- **Build either one now.** It could not be tested realistically without a provider.

## Consequences

- The baseline follows the specification: one posting for each funding operation.
- Adding this later needs a new kind of ledger account, new funding statuses, more than one posting for each funding operation, and a changed commit-time check. Existing ledger rows stay as they are.
- A customer whose payout fails will see a debit and then a matching credit.
