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
