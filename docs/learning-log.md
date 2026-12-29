# Learning log

Takeaways from each phase, newest phase last. "Observed" means it was run on PostgreSQL 18.7.

## Phase 0: repo-foundation (29 December 2026)

1. **A green check can prove nothing.** A test that only asserts "it failed" also passes on a typo or a wrong password. Assert the exact SQLSTATE and include something that must succeed.
2. **Prefer failures that are loud and safe.** A forgotten explicit grant fails with `42501`. A forgotten `REVOKE` after a broad default grant fails silently and leaves access open.
3. **A lock does not give you a fresh snapshot.** Observed under `REPEATABLE READ`: an advisory lock followed by a read returned a stale balance with no error, while `FOR UPDATE` failed with `40001`. Under `READ COMMITTED`, both saw the new balance. This matters for OD-01.
4. **One race can produce two error codes.** Observed: a concurrent `CREATE ROLE` fails with `23505` if the other transaction is still open when it starts, and with `42710` if it has already committed.
5. **"Not a superuser" does not mean the triggers run.** Observed: a stored `session_replication_role = 'replica'` stopped ordinary and deferred triggers for a role with no special attributes.
6. **Correcting the configuration does not correct what is already running, or what was already written.** Stored settings are read at login, so sessions opened while the bad setting existed keep it after Apply. Rows they wrote were never checked, and the balance trigger did not run for them either.

### If triggers may have been disabled

1. Stop money traffic.
2. Run Apply.
3. End every session of the affected role, then let the pool reconnect.
4. On the new connections, confirm that `SHOW session_replication_role` returns `origin`.
5. Check everything written since the setting appeared: balanced postings, matching business records, and balances equal to entries.
6. Correct any damage with new postings, never by editing rows. Resume traffic only after that.

## Phase 1: db-baseline (29 December 2026)

1. **Lock the row you check before you trust it.** Observed: without `FOR SHARE` in the balance trigger, a deposit racing with a close left a `CLOSED` account holding ₦10,000. Without `FOR UPDATE` in `accounts_guard`, the same happened when closing from an old `REPEATABLE READ` snapshot.
2. **Some rules can be checked per row, others only at `COMMIT`.** The overdraft check runs with each entry. "Two lines that balance" cannot, because the first line is always unbalanced, so it is deferred. Observed: checking only the header or only the entries misses a bad write each.
3. **Uncommitted does not mean unnoticed.** Halfway through a transfer, other sessions still read the old balance, but anyone who wants to change that balance waits for the row lock.
4. **Correct transfers can still deadlock.** Ada to Bola and Bola to Ada, each debiting first, end up waiting for each other. PostgreSQL aborts one with `40P01`. No balance is wrong, because the aborted transaction rolls back completely. Nothing in the schema prevents this. The API must lock both balance rows in one fixed order before inserting entries, and retry the whole transaction from `BEGIN` if one still occurs. Not run yet; phase 6 builds the lock order and retry, and phase 9 tests opposing transfers.
5. **`ENABLE ALWAYS` has to cover the triggers that write too.** Observed in a `replica` session: with only the refusing triggers set to `ALWAYS`, an ₦80,000 transfer from ₦50,000 was saved and no balance changed.
6. **A schema tool sees only what it models.** Observed: `prisma migrate diff` missed a missing `CHECK`, partial index and trigger, and an extra grant. The `pg_dump` snapshot caught them all.
