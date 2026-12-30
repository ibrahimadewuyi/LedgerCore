# LLD: api-skeleton

**Status:** Approved, 30 December 2026.

## 1. Requirements

- A NestJS API in `apps/api` starts, connects as `ledgercore_api` and shuts down cleanly.
- Every later feature gets the same transaction helper, audit service, error responses, request ids, logs and health checks from here.
- No money moves without an audit row, and a refusal leaves one too.
- A misconfigured API is noticed at once, not after it has served traffic.

Out of scope: login, roles and rate limits (phases 3 and 4), posting, retries and lock order (phase 6), metrics and alerts (phase 17).

## 2. Invariants at risk

| Rule | Enforced by |
|---|---|
| A committed success has its audit row, and a rolled-back one does not | `recordSuccess` takes a `Tx` and writes on it |
| A refusal is recorded after the rollback | `recordRefusal` throws if a transaction is open |
| The API has only the grants of `ledgercore_api` | A check on every new connection |
| Triggers and foreign keys are active | The same check: `session_replication_role` is `origin` |
| A ledger bug never looks like a customer error | Only recognised refusals become `422`; the rest are `500` |

## 3. API

| Endpoint | Passes when | Response |
|---|---|---|
| `GET /health/live` | The process responds. No dependencies | `200` |
| `GET /health/ready` | PostgreSQL is reachable, the role and settings are right, and the API's own migration is applied | `200`, or `503` |

`ready` reports Redis as `ok` or `degraded`. Redis being down never makes it fail.

The body holds only `status`, `database` and `redis`. The reason for a failure goes to the log, because the endpoint is public.

### Errors

| Case | Recognised by | Status and code |
|---|---|---|
| Not enough money | `23514` and the quoted name `"account_balances_non_negative_check"` in the message | `422 INSUFFICIENT_FUNDS` |
| Account frozen or closed | SQLSTATE `LC001` | `422 ACCOUNT_NOT_ACTIVE` |
| Connection refused by our check, PostgreSQL unreachable, or no free connection within two seconds | Connection error | `503 SERVICE_UNAVAILABLE` |
| Unknown route, or a malformed or oversized body | HTTP error | Its own status, such as `404`, `400` or `413` |
| Anything else | No match | `500 INTERNAL_ERROR` |

The body is `{ "code": "...", "message": "...", "requestId": "..." }`. It never contains database text.

### Request id

An incoming `X-Request-Id` is kept if it matches `^[A-Za-z0-9._-]{1,64}$`. Otherwise the API creates a UUID. The id is returned in the `X-Request-Id` response header. Callers can repeat an id, so it helps tracing but proves nothing.

## 4. Data model

One new migration. The baseline is not edited.

1. `GRANT SELECT (migration_name, finished_at, rolled_back_at) ON _prisma_migrations TO ledgercore_api`. The API still cannot read `logs`, which holds error text.
2. `apply_entry_to_balance` raises `LC001` instead of `23514` when the account is closed or frozen. Nothing else in the function changes.

The phase 1 tests for those two refusals then expect `LC001`. The snapshot is regenerated and its difference reviewed.

**Migrations must not break the version already running,** because old copies keep serving after a migration. Removing a column takes two releases: stop using it, then drop it.

## 5. Classes and interfaces

```mermaid
classDiagram
  class TransactionRunner { +run(fn: (tx: Tx) => Promise~T~) Promise~T~ }
  class AuditService { +recordSuccess(tx: Tx, event) Promise~void~; +recordRefusal(event) Promise~void~ }
  class PrismaService
  class ConnectionCheck { +verify(connection) }
  class ReadinessService { +check() }
  class ErrorFilter
  AuditService --> TransactionRunner
  TransactionRunner --> PrismaService
  PrismaService --> ConnectionCheck
  ReadinessService --> ConnectionCheck
  ErrorFilter ..> DatabaseErrorMapper
```

- **`Tx`** is Prisma's transaction client with a private marker. Only `TransactionRunner` creates one. Without the marker, the ordinary client type-checks as a transaction client.
- **`TransactionRunner.run`** notes the open transaction in `AsyncLocalStorage`. Calling `run` inside `run` throws, because it would take a second connection.
- **Lint rule:** `$transaction` is allowed only in `TransactionRunner`.
- **`recordRefusal`** accepts `DENIED` or `FAILURE`. If its insert fails, it logs the full event as an error and returns, so the client's response does not change.
- **`DatabaseErrorMapper`** handles both shapes Prisma produces: an error inside a statement, and the different class thrown when a deferred check fails at `COMMIT`.

### Configuration

- Read and validated once, at start-up. A missing or invalid value stops the API with the variable's name, never its value.
- Required, with no defaults: `LEDGERCORE_ENV`, `API_HOST`, `API_PORT`, `API_DATABASE_URL`, `REDIS_URL`.
- `API_HOST` is the address the API listens on. `.env.example` uses `127.0.0.1`, so a laptop's API is not reachable from its network. There is no default, because a container needs a different value.
- The API never reads the owner's or administrator's variables.

### Packages

NestJS 12.8.0 on Express, `zod` for configuration, `pino` for JSON logs, and `redis` for the health check. All are pinned exactly. NestJS needs its own `tsconfig.json`, because the root one forbids syntax that decorator classes commonly use.

## 6. Sequence

```mermaid
sequenceDiagram
  participant C as Client
  participant S as Service
  participant T as TransactionRunner
  participant A as AuditService
  participant D as PostgreSQL
  C->>S: request
  S->>T: run(fn)
  T->>D: BEGIN, do the work
  alt accepted
    S->>A: recordSuccess(tx, event)
    A->>D: insert SUCCESS on the same transaction
    T->>D: COMMIT
    S-->>C: 201
  else refused
    D-->>T: 23514 or LC001
    T->>D: ROLLBACK, release the connection
    S->>A: recordRefusal(event)
    A->>D: insert DENIED in its own transaction
    S-->>C: 422
  end
```

## 7. Transaction and concurrency

- A request never holds two connections, so refusals cannot exhaust the pool while waiting for each other.
- The connection check runs once per new connection, before any query. It needs `session_user` and `current_user` to be `ledgercore_api`, and `session_replication_role` to be `origin`.
- `ready` opens a fresh connection each time, so it sees a new bad setting at once and does not depend on a busy pool. Simultaneous calls share one check, and its result is reused for one second.
- A pool of 10 connections, and a two-second limit on getting one. Measured properly in phase 12.
- Isolation level and retries are decided in phase 6. `TransactionRunner` is where they will go.

## 8. Failure modes

| Failure | Result |
|---|---|
| PostgreSQL unreachable at start-up | The API starts, `ready` fails, and it keeps trying |
| Wrong password at start-up | The same as unreachable: it can correct itself during a password rotation, and no connection opens |
| Wrong role or setting at start-up | Logs what was wrong and exits |
| Wrong role or setting on a later connection | That connection is dropped, an error is logged and `ready` fails. Good connections keep working |
| The API's migration is missing or unfinished | `ready` fails |
| A newer migration is applied | `ready` passes |
| Redis is down | `ready` passes and reports `degraded` |
| The refusal's audit insert fails | Same `422`; the full event is logged as an error |
| Crash between the rollback and the refusal's insert | The refusal record is lost. Accepted: no money is involved |
| Connection lost during `COMMIT` | The outcome is unknown, so the API returns `500` and does not record a refusal. Phase 7 makes repeating the request safe |
| Shutdown | `ready` fails first, running requests finish, then connections close. There is no pause for a load balancer yet; phase 18 decides it |

Logs never contain PostgreSQL's `detail` text, because it can include a row's values, such as a password hash. They keep the SQLSTATE, constraint name and request id.

## 9. Tests

All use a real PostgreSQL, connected as `ledgercore_api`.

| ID | Case | Expected |
|---|---|---|
| S1 | A success whose posting fails at `COMMIT` | No money and no `SUCCESS` row |
| S2 | A refusal | No money, and one `DENIED` row with the request id |
| S3 | The refusal's audit insert fails | Same `422`; the event is in the error log |
| S4 | More simultaneous refusals than the pool has connections | All finish; none times out |
| S5 | `recordRefusal` or `run` inside a transaction | Throws, and the transaction rolls back |
| S6 | The ordinary client passed to `recordSuccess`; `$transaction` used elsewhere | Type check and lint fail |
| S7 | Real overdraft, frozen, closed and unbalanced postings | `422`, `422`, `422`, `500` |
| S8 | A failure on a row holding a password hash | It appears in neither the response nor the logs |
| S9 | Request ids: valid, 64 characters, 65 characters, line breaks, missing | The first two are kept, the rest replaced |
| S10 | Start as `ledgercore_owner`, and with `replica` or another `role` stored | Exits and names the problem |
| S11 | Add the bad setting while running | New connections are refused, `ready` fails, and `live` passes. After the fix, `ready` recovers |
| S12 | Stop PostgreSQL, then start it | `ready` fails and recovers without a restart; `live` always passes |
| S13 | Stop Redis | `ready` passes with `degraded` |
| S14 | Own migration missing, unfinished or rolled back; a newer one present | Fails for the first three, passes for the last |
| S15 | Read `logs` from `_prisma_migrations` as the API | `42501` |
| S16 | A missing or invalid setting | Exits with the variable's name and no value |
| S17 | Start with a wrong database password | The API starts, `live` passes, `ready` fails, and the log has `28P01` but not the password. Once the password is right, `ready` recovers without a restart |
| S18 | Start with `API_HOST=127.0.0.1` | It listens on that address only |

## 10. Options rejected, and why

- **A different response when the refusal's audit fails:** the refusal is still correct, and an error invites a retry.
- **An "attempted" row before each operation:** it survives a crash, but adds a commit to every operation to protect a record that involves no money.
- **One `record` method:** using the wrong client would leave a permanent false `SUCCESS`.
- **`ready` requires the newest migration to match exactly:** every migration would take all old copies out of service.
- **Checking the role only at start-up:** settings are read at login, so later connections can differ.
- **Constraint names alone to recognise errors:** Prisma drops the name when a trigger raises the error.

See also ADR-018 to ADR-020.

## 11. Two related changes

1. **Remove `CREATEDB` from `ledgercore_owner` in every environment.** It existed only for `prisma migrate dev`, which is not used. `LEDGERCORE_ENV` stays required. Existing development databases need `npm run db:apply` once.
2. **CI fails on high or critical `npm audit` findings in runtime packages.** On 30 December 2026 there were 22 findings, 4 of them high, all in development tools. Those are reviewed when we upgrade.
