# ADR-028: One open account per currency, with a random number

**Status:** Accepted, 1 January 2027.

## Context

If the reply to "open an account" is lost, the app asks again. Idempotency keys arrive in phase 7, and the API cannot delete an account. The baseline allows any number of accounts per user and currency. Every account needs a unique 10-digit number, which the API supplies and other customers will type.

## Decision

- A user has at most one account per currency that is not closed. A repeated request returns the existing one.
- A partial unique index on `(user_id, currency) WHERE status <> 'CLOSED'` enforces this. The API also locks the user row first, so simultaneous requests take turns.
- The number is random, from `crypto.randomInt`, and never starts with 0.
- A taken number is skipped with `INSERT ... ON CONFLICT (account_number) DO NOTHING`, at most 5 times in one transaction. After that the API returns `500`.

## Alternatives

- **A plain unique constraint.** Closing is permanent, so a user with a closed account could never have a working one again.
- **Several accounts per currency.** A retry would create an unwanted account until phase 7.
- **Numbers in sequence.** They reveal how many accounts are opened, and a neighbour's number.
- **Catch the error and insert again.** Observed: after `23505` the transaction refuses every statement with `25P02`. Retrying the whole transaction works, but must tell the two `23505`s apart.
- **A check digit.** It catches typing errors, but is hard to add later. Phase 9 shows the recipient's name instead.

## Consequences

- There are no transfers between a user's own accounts. The specification's "a user may hold several accounts" means one per currency.
- A frozen account counts as open, so a freeze cannot be avoided by opening another.
- Existing tests that give one user several accounts in one currency need a user for each account.
- With a million accounts, a number is already taken about once in 9,000 attempts.
- Allowing several accounts later only needs the index dropped.
