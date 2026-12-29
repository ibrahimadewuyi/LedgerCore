# LLD: db-baseline

**Status:** Approved, 29 December 2026.

## 1. Requirements

Agreed 29 December 2026.

- One migration takes an empty, provisioned database to the full schema: 14 tables, with their constraints, triggers, grants and seeded currencies.
- It runs as `ledgercore_owner`, never as a superuser, so a missing privilege fails in CI.
- Every constraint, trigger and grant has a test that tries to break it. Tests of grants use the restricted roles.
- The specification's 31 database checks are run again on PostgreSQL 18.7.
- The tables are rebuilt from the specification's Prisma schema and constraint lists, because `db/01_schema.sql` is missing.

Out of scope: endpoints, services, retries, and anything deferred by ADR-014 to ADR-016.

## 2. Invariants at risk

### Every posting balances and is never extended

One function checks that the number of lines equals `entry_count` and that debits equal credits. Two deferred constraint triggers call it at `COMMIT`:

| Trigger | The bad write only it catches |
|---|---|
| `ledger_transactions_verify` | A header with no lines |
| `ledger_entries_verify` | A balanced pair added to an old posting by a later transaction |

Both cases were reproduced on PostgreSQL 18.7 with a simplified schema, 29 December 2026.

### Balances match the entries and never go negative

- `ledger_entries_apply_balance` updates the balance immediately, not at `COMMIT`. The API then learns of insufficient funds before it prepares a response.
- `CHECK (balance_minor >= 0)` refuses the overdraft.
- The trigger locks balances in the order the lines are inserted, so opposing transfers can deadlock. Phase 6 prevents this by locking both balances in ascending account id order first.

### Only the trigger changes a balance

- `ledgercore_api` can update only `updated_at` on `account_balances`. That is enough to lock a row, not to change money.
- The trigger function is `SECURITY DEFINER`, so it runs as `ledgercore_owner`. It is protected by:
  - a fixed `search_path` with `pg_temp` last;
  - schema-qualified object names;
  - `EXECUTE` revoked from `PUBLIC`;
  - runtime roles that cannot create objects in the schema or change the function.
- **Limit:** someone who controls the API's connection can still insert a valid, balanced transfer between other people's accounts. The database cannot tell that it was not requested.

### The rules stay on

Every trigger is set to `ENABLE ALWAYS`, so a session in `replica` mode cannot skip it. A catalogue test fails if a new trigger lacks the setting. Foreign keys remain unenforced in such a session. See ADR-017.

### A closed account holds no money

Closing checks the balance and changes the status. Posting checks the status and changes the balance. Each locks the row it checks before trusting it:

- `apply_balance` reads the account's status `FOR SHARE`. Several postings can hold this lock together, but closing must wait for all of them.
- `accounts_guard` reads the balance `FOR UPDATE`. Closing also locks the account row, because it updates that row.
- Both take the account first, then the balance, so they cannot deadlock with each other.

Raced on PostgreSQL 18.7 with a simplified schema, 29 December 2026. Without `FOR SHARE`, the account ended `CLOSED` holding ₦10,000. With it, the later of the two operations was refused in both orders.

`FOR UPDATE` matters at `REPEATABLE READ`, which trusts an old snapshot. If a deposit commits after the closing transaction's first read, a plain read still shows an empty balance, and the account ended `CLOSED` holding the money. With `FOR UPDATE`, closing fails with `40001`. Found by testing on 29 December 2026.

### History cannot be wiped

`TRUNCATE` does not fire row triggers, so each table that needs protection has a statement trigger that refuses it:

- From the specification: `ledger_entries`, `ledger_transactions`, `audit_logs`.
- Added here: `transfers`, `funding_operations`, `idempotency_keys`, `account_balances`.

Runtime roles have no `TRUNCATE` privilege. These triggers protect against a mistake made as the owner. Test suites therefore cannot clean up with `TRUNCATE`; each one uses a fresh database.

### The other invariants

| Rule | Enforced by |
|---|---|
| Amounts are positive | `CHECK` |
| A posting has one currency; no cross-currency transfers | Composite foreign keys that include the currency |
| No transfer to the same account | `CHECK` |
| A transfer or funding record matches its entries, and each posting has exactly one record | Deferred trigger |
| One transfer has one posting; a posting is reversed at most once | `UNIQUE` |
| A reversal mirrors its original, and the original is marked `REVERSED` | Deferred triggers |
| Ledger and audit rows never change | No grant, plus triggers that also stop the owner |
| An idempotency key is used once and committed only with a result | `UNIQUE` and a deferred trigger |
| An external reference is credited once per provider | `UNIQUE (provider, external_reference)` |

## 3. API

None in this phase.

## 4. Data model

### Grants for `ledgercore_api`

**The API inserts only what it alone knows. The database sets the id, the creation time and the starting status.** The specification grants every column on insert. That would let a mass-assignment bug create an admin, and let the API backdate a posting.

| Table | Select | Insert | Update |
|---|---|---|---|
| `users` | yes | `email`, `password_hash`, `updated_at` | `email`, `password_hash`, `updated_at` |
| `refresh_tokens` | yes | all except `id`, `created_at` and the three update columns | `used_at`, `revoked_at`, `replaced_by_id` |
| `accounts` | yes | all except `id`, `created_at`, `status` | `status`, `updated_at` |
| `account_balances` | yes | none | `updated_at` |
| `ledger_transactions`, `ledger_entries` | yes | all except the id and time | none |
| `audit_logs` | yes | all except the id and time | none |
| `transfers`, `funding_operations` | yes | all except `id`, `created_at`, `status`, `reversed_at` | `status`, `reversed_at` |
| `idempotency_keys` | yes | all except `id`, `created_at` | `response_status`, `response_body`, `resource_id` |
| `supported_currencies`, `ledger_accounts` | yes | none | none |
| `reconciliation_batches`, `reconciliation_items` | none | none | none |

- No table grants `DELETE` or `TRUNCATE`. Phase 13 grants `DELETE` on `idempotency_keys` with its cleanup job.
- In the Prisma schema, every time or enum default that the database sets uses the empty form, `dbgenerated()`. Otherwise Prisma sends the value itself. The empty form also keeps `prisma migrate diff` from reporting the time columns as changed. With the specification's `@default(CUSTOMER)`, Prisma 7.10.1 could not register a user (`42501`).
- **Do not fix that error by widening a grant.** Tests insert through Prisma as `ledgercore_api`, and others confirm that setting `role`, a status or a posting time is refused.
- Creating the first admin is a separate operation run by an operator, built in phase 4. No endpoint disables users yet; the feature that needs it adds the grant on `status`.
- **Limit:** `now()` is the time a transaction started, not when it committed, so postings can commit in a different order from their times. Phase 11 must allow for this.

### Grants for `ledgercore_recon`

- `SELECT` on `supported_currencies`, `accounts`, `account_balances`, `ledger_accounts`, `ledger_transactions`, `ledger_entries`, `transfers` and `funding_operations`.
- Write grants on the reconciliation tables and `audit_logs` come in phase 14, when the role can log in.

### Tables, constraints and indexes

As in the specification's tables 8 to 21 and Appendix A, with the changes recorded in this document. The seed is the five currencies in Appendix B; the trigger creates their clearing accounts.

## 5. Files

| File | Purpose |
|---|---|
| `prisma.config.ts` | Paths, and the owner's connection from the environment |
| `db/schema.prisma` | The model the API will use |
| `db/migrations/<timestamp>_baseline/migration.sql` | Hand-written: tables, constraints, functions, triggers, grants, currencies |
| `db/schema.snapshot.sql` | The approved `pg_dump --schema-only` output |
| `db/test/schema/` | The tests in section 9 |

Commands: `npm run db:migrate` applies migrations as `ledgercore_owner`. `npm run db:snapshot` rewrites the snapshot and is never run by a test or by CI.

## 6. Sequence

Provision the roles, then migrate as the owner, then test as the restricted roles. If a migration fails, nothing from its file is kept. Fix the file, run `prisma migrate resolve --rolled-back <name>`, and migrate again.

## 7. Transaction and concurrency

- **Every migration file starts with `BEGIN` and ends with `COMMIT`.** Prisma 7.10.1 does not add a transaction. Without one, a failing file kept the table it had already created, and the next attempt failed because that table existed. With one, nothing was left behind.
- A statement that cannot run in a transaction, such as `CREATE INDEX CONCURRENTLY`, gets its own migration file with a comment that says why.
- **Do not use `prisma migrate dev`.** It misreads the enum defaults and generated `ALTER COLUMN "status" DROP DEFAULT`, which would break inserts that leave the column to the database. Migrations are written by hand and applied with `prisma migrate deploy`.

## 8. Failure modes

| Failure | Result |
|---|---|
| A statement fails | The file is rolled back. Prisma refuses further migrations until it is resolved. It reports only that the transaction is aborted; the original error is in the PostgreSQL log |
| Roles were not provisioned | The first `GRANT` fails and the file is rolled back |
| Run as the wrong role | `ledgercore_api` cannot create objects, so it fails |
| An applied file is edited later | Not allowed: corrections are new migrations. The snapshot shows the final result in review |

## 9. Tests

Each test file uses a fresh database.

| ID | Case | Expected |
|---|---|---|
| B1 | Migrate an empty, provisioned database as the owner | Succeeds; 14 tables, 5 currencies, 5 clearing accounts |
| B2 | Compare the schema with the snapshot | Identical. The two `Dumped ... version` comment lines are left out, because they change when the image is rebuilt. The test never writes the file |
| B3 | Compare the Prisma model with the database | Only the known enum default lines |
| B4 | The specification's checks 1 to 30 | The outcome it lists. Refusals have the exact SQLSTATE |
| B5 | Break every other constraint and trigger | Refused with the exact SQLSTATE |
| B6 | Use every privilege a runtime role should not have, per table and column | `42501` |
| B7 | Register, open an account and post a transfer through Prisma as `ledgercore_api` | Succeeds; ids, times and starting statuses come from the database |
| B8 | Set `role`, a starting status or a posting time as `ledgercore_api` | `42501` |
| B9 | Repeat the bad writes in a `replica` session | Every trigger still refuses |
| B10 | Read each trigger's setting from the catalogue | All are `ENABLE ALWAYS` |
| B11 | Race a deposit against closing the account, in both orders. Also commit a deposit after the closing transaction's first read, at each isolation level | The later one is refused; no closed account holds money. After an earlier read: `23514` at `READ COMMITTED`, `40001` at the other two |
| B12 | `TRUNCATE` each protected table as the owner | Refused |
| B13 | Every migration file | Starts with `BEGIN` and ends with `COMMIT`, unless it states why not |
| B14 | After every test file | Balances equal entries; debits equal credits |

Check 31, the Go role recording an audit event as a user, needs the audit grant that arrives in phase 14. Here its trigger is tested with a grant made only inside the test database.

## 10. Options rejected, and why

See ADR-014 to ADR-017. Also rejected here:

- **Deferring the balance update to `COMMIT`:** the API would learn of insufficient funds only when the commit fails.
- **Granting the API `UPDATE` on `balance_minor`:** a bug could create money.
- **Our own catalogue queries as the snapshot:** they show only the categories we thought of.
- **Relying on the Prisma comparison:** it did not notice a missing `CHECK`, partial index or trigger, or an extra grant.
