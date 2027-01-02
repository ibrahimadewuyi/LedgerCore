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

## Phase 2: api-skeleton (30 December 2026)

1. **A success and a refusal need different transactions.** A `SUCCESS` row commits with the money. A `DENIED` row is written after the rollback, because the failed transaction can no longer keep anything.
2. **Never ask for a second connection while holding the first.** Observed with more simultaneous refusals than the pool has connections: writing the refusal before the rollback gave `503` instead of `422`. Release first, then write.
3. **A type can look strict and still let the mistake through.** Observed: Prisma's transaction type accepts the ordinary client, so a false `SUCCESS` row would compile. A private marker makes the compiler refuse it.
4. **A lost connection during `COMMIT` means "unknown", not "failed".** The database holds the money and its audit row, or neither. A `FAILURE` row could be false and could never be corrected, and an automatic retry could move the money twice. The API returns `500` and logs it. Phase 7's idempotency keys make repeating the request safe.
5. **An SQLSTATE can have several meanings.** `23514` covered both an overdraft and a bug in our own posting code. Recognise the exact refusals and treat the rest as our fault. Observed: Prisma drops the constraint name when a trigger raises the error.
6. **`live` and `ready` lead to different actions.** Failing `live` restarts the process, so it checks nothing a restart cannot fix. `ready` accepts migrations newer than its own; otherwise every migration would take all running copies out of service.
7. **The wrong role fails silently.** Connected as the owner, everything works and no grant protects anything. Settings are read at login, so every new connection is checked.
8. **A reply and a log line can arrive in either order.** Observed in CI: a test read the API's log right after its HTTP reply, and the line had not arrived yet. Wait for a line you expect. Claim that something is absent only after the process has ended, because a late leak passes unnoticed.

## Phase 3: auth (31 December 2026)

1. **Lock something that already exists, not the row a race is about to create.** Observed: with only the token locked, revoking a family missed the successor that a running refresh was inserting, and it stayed live with no error. Refresh, reuse, login, logout and disabling a user therefore lock the user row first.
2. **After waiting for a lock, read again.** What was read before the wait may be out of date. At `READ COMMITTED` the next statement sees what the previous holder committed. Observed: at `REPEATABLE READ` the revocation failed with `40001` instead.
3. **Throwing inside a transaction undoes the work that led to the refusal.** Reuse is refused, but the revocation must stay. Return the result, commit, then throw. The revocation is a change that happened, so its audit row commits with it.
4. **A lost reply looks exactly like theft.** The refresh commits, but the browser still has the old token. A retry after 3 seconds gets `409`; a first retry after 15 seconds revokes the family. This is a choice, not a bug: the server cannot tell the two apart, so an honest user sometimes logs in again and a thief does not keep access. The 10 seconds are for two tabs refreshing together. They do not recover a lost token.
5. **`now()` is when the transaction began, not the present.** A request that waited for a lock would judge the 10 seconds by an old time. `clock_timestamp()` gives the moment of the check.
6. **"It returns a string" does not test an identity.** Observed: with every access token saying `ADMIN`, or naming the wrong user, all 86 auth tests still passed. Breaking the code on purpose found this; reading green results did not.

## Phase 4: access-control (1 January 2027)

1. **A check is only as fresh as the wait after it.** If the admin check runs before a lock wait, the admin can be disabled during the wait, and the write goes ahead on an outdated answer. Check after the locks. At `READ COMMITTED` that read sees what was committed during the wait.
2. **Decide what "allowed" refers to.** After the check, an admin can still be disabled before the write commits. That is not a bug here: the admin was active when the action was authorised, so the action counts as having come first. Locking the admin's row with `FOR SHARE` would give a stronger rule: once disabling has committed, nothing of theirs commits later. It would not stop a write that already holds the lock; disabling would wait for it.
3. **A lock protects a rule only if every side takes it.** Observed: with only `admin:grant` locking the user row, an admin ended up with an account. Opening an account must lock the same row, then read the role.
4. **A timeout does not mean "it did not happen".** Observed: some answers from Redis took over 100 ms, and those attempts were counted again from zero in memory. Up to 8 of 50 simultaneous logins then reached the password check instead of 5, and up to 10 when the fault was put back on purpose. Memory now counts every attempt first, and the higher count decides. A client that times out on a committed transfer faces the same uncertainty (phase 7).
5. **A test that fails now and then is evidence.** The full check was green while this bug existed. Repeating the test under load found it. Holding back Redis's answers on purpose made it fail every time.
6. **"Not yours" and "does not exist" must look the same to the caller, but not to us.** Both give the same `404`, and the audit row records which one it was.
7. **An address in a header is a claim.** `X-Forwarded-For` counts only when a listed proxy sent it, read from the right. Otherwise each caller chooses their own address and avoids the limits.

## Phase 5: accounts (1 January 2027)

1. **A constraint protects a rule within one table; a lock on a shared row protects a rule across tables.** The unique index stops a second open account, but not an admin who owns one. Opening reads the role and inserts an account; `admin:grant` looks for accounts and changes the role. Without a shared lock, both can commit (write skew). Locking the same user row makes them take turns.
2. **An index gives safety; the lock also gives the right answer.** With only the index, simultaneous requests to open an account still leave one account, but a request that loses gets `23505` and a `500` instead of `200` with the existing account.
3. **After a lock wait, only the locked row is fresh.** Observed: one statement that locked the account and joined its balance waited for a deposit, then still returned 0. A second statement returned 1,000,000. Read other rows in a new statement after the lock.
4. **A row can be protected without locking it, if every writer must first lock another.** Closing reads the balance without locking it. A deposit that arrives then waits for the account, finds it `CLOSED`, and is rolled back with `LC001`. This holds only because the trigger makes every posting lock the account.
5. **A shared lock can keep an exclusive one waiting.** Observed: with postings taking `FOR SHARE`, a freeze waited 10 seconds behind 3 busy clients, until they stopped. With `FOR NO KEY UPDATE` it took 46 ms, at about the same throughput.
6. **Put the order of the steps in one place.** `AdminWrites` locks, checks the admin, writes, then audits. A service supplies two of the steps and cannot move the check or forget the audit row.
7. **Give a field in a permanent log one meaning.** `reason` was about to hold a refusal code in some rows and an admin's own words in others, so a search for `USER_DISABLED` would have missed some. Audit rows cannot be corrected later.

## Extra: api-docs (2 January 2027)

1. **A route added outside the framework has none of its guards.** Observed: Swagger puts its page straight on Express, so `/docs` answered `200` without a token while `/accounts` gave `401`. The page therefore exists only in development, and that setting is never guessed.
2. **Share one source where you can; where you need two, compare them using real output.** Request bodies on the page come from the schemas that validate them. Replies are described a second time, so a test compares each description with a real reply.
3. **A type is only a claim about data from outside the program.** An extra column in a raw SQL query reaches the customer without a compile error, because TypeScript trusts the declared row type. Only the test that looks at the real reply notices it.
