# LLD: accounts

**Status:** Approved, 1 January 2027. Decisions: ADR-028, ADR-029, ADR-030.

## 1. Requirements

- A customer opens an account in a supported currency, lists their own accounts and reads one, each with its balance.
- An admin freezes, unfreezes or closes any account.
- Later phases can write for an admin without being able to forget a check or an audit row.

Out of scope: money movements (phases 6 to 10), statements, admin reads and searching for an account (phase 11), customers closing their own account, more than one hold on an account. Until phase 11 an admin needs the account's id.

## 2. Invariants at risk

| Invariant | Enforced by |
|---|---|
| At most one account per user and currency that is not closed | Partial unique index; the user row lock makes requests take turns |
| An admin never owns an account | Opening and `admin:grant` lock the same user row (ADR-027) |
| A closed account holds no money and never reopens | Trigger from phase 1; the API checks first, for a clear answer |
| No ordinary posting commits after a freeze | Trigger from phase 1; postings lock the account exclusively from phase 6, so the freeze also gets in quickly |
| Customers see only their own accounts | `requireOwned`; the list filters by `user_id` |
| Every accepted or refused admin action leaves an audit row | `AdminWrites` |

## 3. API

| Route | Who | Success | Refusals |
|---|---|---|---|
| `POST /accounts` with `currency` | Customer | `201` new, `200` existing | `403 FORBIDDEN`, `422 CURRENCY_NOT_SUPPORTED` |
| `GET /accounts` | Customer | `200`, own accounts, closed ones too, oldest first | None |
| `GET /accounts/:id` | Customer | `200` | `404 ACCOUNT_NOT_FOUND` |
| `POST /admin/accounts/:id/freeze` with `reason` | Admin | `200` | `404 ACCOUNT_NOT_FOUND`, `422 ACCOUNT_CLOSED` |
| `POST /admin/accounts/:id/unfreeze` with `reason` | Admin | `200` | `404 ACCOUNT_NOT_FOUND`, `422 ACCOUNT_CLOSED` |
| `POST /admin/accounts/:id/close` with `reason` | Admin | `200` | `404 ACCOUNT_NOT_FOUND`, `422 ACCOUNT_FROZEN`, `422 ACCOUNT_HAS_MONEY` |

A malformed body or id gets `400`. Limits and `401` are as in phase 4.

A customer sees:

```json
{
  "id": "…", "accountNumber": "7719203358", "status": "ACTIVE",
  "currency": "NGN", "minorUnit": 2, "balanceMinor": "5000000"
}
```

- `balanceMinor` is a string, because JSON numbers lose exactness above 2^53 in JavaScript. `minorUnit` is the number of decimals: 2 for NGN, 0 for JPY, 3 for KWD.
- The balance was true when it was read. It does not promise that the money is still there.
- An admin sees `id`, `accountNumber`, `status` and `changed`, but no balance. Looking at a customer's money must be audited, which is phase 11.
- `reason` is 1 to 200 characters after trimming. It must not contain personal data, because audit rows cannot be deleted.
- Opening again in a currency that was deactivated later still returns the existing account with `200`. Only a new account needs an active currency.

### What each action does

| Now | Freeze | Unfreeze | Close |
|---|---|---|---|
| `ACTIVE` | `FROZEN` | No change | `CLOSED` if the balance is zero |
| `FROZEN` | No change | `ACTIVE` | Refused |
| `CLOSED` | Refused | Refused | No change |

### Audit

| Event | Row |
|---|---|
| Account opened | `SUCCESS`, `account.open` |
| Open repeated, existing account returned | None: nothing changed, and there is no reason to lose |
| Open refused: disabled, or no longer a customer | `DENIED` with `reason`, a code |
| Unsupported currency | None: it is a mistake in the input |
| Admin action accepted | `SUCCESS` with `adminReason` and `changed` |
| Admin action refused, also for a missing account | `DENIED` with `adminReason` and `reason`, a code |

In every `DENIED` row, `reason` is the code for why it was refused, as in earlier phases. The text that the admin sends as `reason` is stored as `adminReason`, so one search finds every refusal of a kind.

## 4. Data model

One new migration, with one index:

```sql
CREATE UNIQUE INDEX accounts_one_open_per_currency ON accounts (user_id, currency) WHERE status <> 'CLOSED';
```

- The version already running opens no accounts, so the index cannot break it. The API requires this migration to be `ready` (ADR-020).
- The migration fails if duplicates exist. There are none to expect, because no API route has ever opened an account.
- No new grants. The API already has `INSERT` on the four columns it needs and `UPDATE` on `status` and `updated_at`.

## 5. Classes and interfaces

```mermaid
classDiagram
  class AccountsController
  class AdminAccountsController
  class AccountsService { +open(caller, currency) +list(caller) +get(caller, id) }
  class AccountStatusService { +freeze(caller, id, reason) +unfreeze(caller, id, reason) +close(caller, id, reason) }
  class AdminWrites { +run(caller, event, steps) }
  AccountsController --> AccountsService
  AdminAccountsController --> AccountStatusService
  AccountsService --> AccountAccess
  AccountsService --> TransactionRunner
  AccountsService --> AuditService
  AccountStatusService --> AdminWrites
  AdminWrites --> TransactionRunner
  AdminWrites --> RoleCheck
  AdminWrites --> AuditService
```

```ts
run<Locked, Result>(caller: Caller, event: AdminEvent, steps: {
  lock: (tx: Tx) => Promise<Locked>;
  write: (tx: Tx, admin: ActiveAdmin, locked: Locked) => Promise<{ changed: boolean; result: Result }>;
}): Promise<Result>
```

- `AdminWrites` lives in `access-control/` and knows nothing about accounts. Deposits and reversals will use it.
- `lock` could still call `requireActiveAdmin` itself, because it has the transaction. That is harmless: the check after `lock` always runs.
- If the account is missing, `lock` returns nothing and `write` refuses. The admin check therefore always comes first.
- It records `DENIED` for a failed admin check, a business refusal and a refusal by the database (ADR-019). Any other error is logged, not audited.

## 6. Sequence: closing while a deposit arrives

```mermaid
sequenceDiagram
  participant T as Deposit
  participant D as PostgreSQL
  participant W as AdminWrites, closing
  T->>D: lock the account, then the balance
  W->>D: BEGIN, lock the account
  Note over W,D: waits
  T->>D: post 1,000,000 kobo, COMMIT
  D-->>W: lock granted, status ACTIVE
  W->>D: requireActiveAdmin
  W->>D: read the balance, in a new statement
  D-->>W: 1,000,000
  W->>D: ROLLBACK, then DENIED row
  Note over W: 422 ACCOUNT_HAS_MONEY
```

## 7. Transaction and concurrency

- **Lock order everywhere:** user, then accounts by ascending id, then balances.
- **Opening** locks the user row `FOR NO KEY UPDATE`, reads role and status, looks for an open account in this currency, and inserts only if there is none. Reads that decide something come after the lock, each in its own statement.
- **Changing a status** locks the account `FOR NO KEY UPDATE`, checks the admin, then decides from the status read after the wait.
- **Closing reads the balance in a second statement.** Observed on PostgreSQL 18.7: one statement that locks the account and joins the balance waited for a deposit, then still returned 0. Its snapshot is from before the wait. The trigger would have refused the close, but as a `500`.
- **Both transactions run at `READ COMMITTED`.** At a stricter level, the reads after the wait would be old.
- **A taken account number** is skipped by `ON CONFLICT (account_number) DO NOTHING`. Naming the column matters: without it, the statement would also hide a second open account.

## 8. Failure modes

| Failure | Result |
|---|---|
| The reply to opening is lost | The repeat gets `200` and the same account |
| The reply to an admin action is lost | The repeat gets `200` with `changed: false`, and a second audit row |
| Lost connection during `COMMIT` | `500`, outcome unknown. Repeating is safe for every route here |
| A crash between the rollback and the `DENIED` row | The refusal is not recorded (ADR-018) |
| Two admins act at once | The account lock puts them in order. The later one decides from the new status |
| One admin lifts another's freeze | Allowed, and visible in the audit log |
| An action waits more than 3 seconds for a lock | `lock_timeout` ends it with `500` until phase 6 decides the response to `55P03` |
| Five account numbers in a row are taken | `500` and a log line. At this scale it means a bug |

## 9. Tests

| ID | Case | Expected |
|---|---|---|
| B1 | Open an account | `201`; a zero balance, a ledger account and one audit row exist |
| B2 | Open again, also when frozen | `200`, the same account, no second row |
| B3 | 20 simultaneous requests to open the same currency | One `201`, the rest `200`, one account |
| B4 | Insert a second open account directly, without the lock | `23505`; allowed once the first is closed |
| B5 | Open after closing | `201`, a different account |
| B6 | Opening races with `admin:grant`, both orders, through the real route | Never an admin with an account |
| B7 | The user is disabled while opening waits for the lock | `403`, no account, one `DENIED` row |
| B8 | An unknown, an inactive and a malformed currency | `422`, `422`, `400` |
| B9 | The number is taken once, then five times | The next number is used; then `500` and nothing is saved |
| B10 | Generated numbers | 10 digits, never starting with 0 |
| B11 | A balance above 2^53, and accounts in NGN, JPY and KWD | The exact string, and 2, 0 and 3 decimals |
| B12 | Someone else's account and a missing one | Identical `404`; the list never shows another user's account |
| B13 | Every cell of the table of actions | Status, response, `changed` and audit row as described |
| B14 | Closing waits for a deposit | `422 ACCOUNT_HAS_MONEY`, not `500` |
| B15 | Freezing and closing at the same time, both orders | The later one sees the new status |
| B16 | For each of the three admin routes: the admin is disabled while it waits for the lock | `403`, nothing changed, one `DENIED` row |
| B17 | `write` without an `ActiveAdmin`, and a `lock` that expects to receive one | Does not compile |
| B18 | An unexpected error inside `write` | `500`, rolled back, logged, no audit row |
| B19 | A missing, blank or too long reason | `400` |
| B20 | After a freeze, an ordinary posting and a reversal | The posting is refused, the reversal is accepted |
| B21 | Open again after the currency is deactivated | `200`, the same account; a customer without one gets `422` |
| B22 | `updated_at` | Moves when the status changes, not on a repeat |
| B23 | The list, when creation order and id order differ | Ordered by creation time |
| B24 | Where account numbers come from | `crypto.randomInt` |
| B25 | A foreign key check on the account while a status change holds its lock | Does not wait |

Tests that give one user several open accounts in one currency get a user for each account. No assertion changes for that. Phase 4's B6 also expects `adminReason`, because its test service now uses `AdminWrites`.

## 10. Options rejected, and why

See also ADR-028 to ADR-030.

- **A separate balance route:** the status and the balance could come from different moments.
- **Hiding closed accounts:** the customer needs them to find old statements.
- **Locking the account and reading its balance in one statement:** it returns the balance from before the wait.
- **Refusing to close a frozen account in the trigger as well:** it is a rule of procedure and protects no money.

## 11. For later phases

- **Phase 6:** postings lock accounts as in ADR-029, with a test of a freeze against at least 3 simultaneous streams of postings. Decide the response to `55P03`.
- **Phases 8 and 10:** deposits and reversals use `AdminWrites`.
- **Phase 9:** show the recipient's name before sending, to catch a mistyped number.
- **Phase 11:** audited admin reads, and finding an account by its number.
