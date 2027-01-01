# LLD: access-control

**Status:** Approved, 31 December 2026.

## 1. Requirements

- A caller reaches only the routes of their role, and a customer only their own rows.
- A refusal does not reveal whether another customer's account exists.
- Guessing passwords is slow, also when Redis is down.
- The API knows the caller's real IP address and records it.
- An operator can make a registered user an admin, and undo it.

Out of scope: account, money and admin endpoints (phases 5 to 11), disabling users, four-eyes approval. The parts built here are tested with test-only routes.

## 2. Rules at risk

| Rule | Enforced by |
|---|---|
| Every route says who may call it | Start-up check; the guard also refuses an unmarked route |
| Each route has the *right* audience | A test that lists every route and its audience |
| A customer cannot act on another customer's account | `OwnedAccount`, a type that only `requireOwned` can create |
| An admin action checks the database, not the token | The guard; for writes, `requireActiveAdmin` again inside the transaction |
| An admin never owns an account | `admin:grant` and opening an account lock the same user row |
| The API cannot make anyone an admin | No grant on `users.role` |
| A caller cannot choose the IP address we count | `X-Forwarded-For` is read only from a listed proxy |

## 3. API

No new endpoints. Every route gets exactly one of `@Public()`, `@CustomerOnly()` and `@AdminOnly()`.

| Refusal | Response | Audit row |
|---|---|---|
| No valid token | `401` | None |
| Wrong role, or an admin who is no longer active or an admin | `403 FORBIDDEN` | `DENIED` |
| Someone else's account | `404 ACCOUNT_NOT_FOUND` | `DENIED`, reason `NOT_OWNER` |
| An account that does not exist | The same `404` | `DENIED`, reason `NOT_FOUND` |
| Over a limit | `429 RATE_LIMITED` with `Retry-After` | None, only a log line |

- `403` is honest because the routes are public knowledge. `404` hides rows.
- A malformed account id gets `400`, which reveals nothing.
- `429` is not audited, because an attacker could fill a table that cannot be cleaned up.
- `429` on refresh leaves the cookie alone. Logout has no limit.

### Limits (OD-12)

| What is counted | Per minute | If Redis is down or slow |
|---|---|---|
| Login: IP address and email together | 5 | Count in memory |
| Login: email | 30 | Count in memory |
| Login: IP address | 60 | Count in memory |
| Registration: IP address | 10 | Count in memory |
| Refresh: user | 30 | Count in memory |
| Every other request that is not `GET`: user | 30 | Count in memory |
| Every other `GET`: user | 300 | Allow |

These are starting values from arithmetic, not measurements.

## 4. Data model

No migration. Two columns that were empty until now are filled: `ip_address` in `audit_logs` and `refresh_tokens`, and `refresh_tokens.user_agent`, cut to 512 characters.

## 5. Classes and interfaces

```mermaid
classDiagram
  class AccessTokenGuard
  class RateLimitGuard
  class RoleGuard
  class RouteAudienceCheck { onApplicationBootstrap() }
  class RateLimiter { +take(limit, subject) }
  class AccountAccess { +requireOwned(caller, id) OwnedAccount }
  class RoleCheck { +requireActiveAdmin(tx, caller) ActiveAdmin }
  RateLimitGuard --> RateLimiter
  AuthService --> RateLimiter
  RateLimiter --> RedisService
  RateLimiter --> MemoryCounters
  RoleGuard --> AuditService
  AccountAccess --> AuditService
```

- **Guard order:** token, then limit, then role. The role check may query the database, so the limit comes first.
- **`OwnedAccount`** holds only what never changes: id, owner and currency. The status is left out, because it may be out of date by the time the money moves. The ownership check runs before the transaction, because the owner of an account can never change. Inside one, `requireOwned` always throws: it would take a second connection while holding the first.
- **`ActiveAdmin`** will be required by every function that writes for an admin.
- **Admin routes need `ADMIN` in both the token and the database.** A customer token from before `admin:grant` works for up to 15 minutes and cannot be revoked. If it was stolen, it must not become an admin token.
- **An unmarked route that is called** gets `403` and a `DENIED` row with the reason `ROUTE_NOT_MARKED`, or `401` without a token.
- **Lists** have no id to check, so they filter by the caller's `user_id`.
- **A transfer's destination** may belong to anyone. Phase 9 gives it its own type.
- **Marks go on each route,** not on a class. Two marks on one route also stop the start-up.

### The caller's address

`TRUSTED_PROXIES` is required: a comma-separated list of addresses or networks, or `none`. The header is read from right to left, skipping listed proxies, and only if the TCP connection comes from one. A network that covers every address is refused, but two halves such as `0.0.0.0/1,128.0.0.0/1` are not noticed.

If a trusted proxy sends something that is not an IP address, the API logs a warning and uses the TCP address. IPv6 callers are counted by /64 network; the full address is stored.

### Counting

- A counter starts at the first attempt and lasts 60 seconds. Setting it and its expiry is one atomic step, so a crash cannot leave a counter that never ends.
- Every attempt counts, successful or not. Unknown emails count like real ones; otherwise a `429` would reveal who has an account.
- **Login checks the IP address, then the pair, then the email, and stops at the first refusal.** If a refused attempt still counted against the email, one IP address could lock Ada out alone.
- These checks run before the Argon2id check, and after validation. A malformed body gets `400` and is not counted, because it never reaches the password check.
- Redis keys contain a SHA-256 of the email, because the typed text may be a password.
- **Every attempt except a `GET` is counted in memory first, then in Redis, and the higher count decides.** A late answer does not mean that Redis did not count, so memory must already know the real number. The higher count also covers a Redis that comes back empty.
- If both counts are over the limit, `Retry-After` follows the counter that ends last.
- If Redis does not answer within 100 ms, memory decides alone for that counter, so a login waits at most about 300 ms. At most 1,000 commands wait for an answer; beyond that, Redis counts as down at once.
- Memory holds at most 100,000 counters. When it is full, Redis decides alone for new subjects; if Redis does not answer either, they are refused until old counters end. Otherwise a flood of made-up emails could lock out real users while Redis works.

### Operator commands

`npm run admin:grant -- <email>` and `npm run admin:revoke -- <email>` connect as `ledgercore_owner`, through `MIGRATION_DATABASE_URL`.

- Grant refuses an unknown email, a disabled user and a user who has any account, open or closed. Revoke also works for a disabled admin.
- Both end the user's logins, so a stolen customer session cannot become an admin session.
- Both write a `SUCCESS` row with actor `SYSTEM` in the same transaction.
- Repeating a command changes nothing and says so.

## 6. Sequence: an admin write

```mermaid
sequenceDiagram
  participant A as Chidi, admin
  participant G as Guards
  participant S as Service
  participant D as PostgreSQL
  A->>G: request with token
  G->>G: token valid, limit not reached
  G->>D: role and status now?
  alt not an active admin
    G->>D: DENIED row
    G-->>A: 403
  else active admin
    G->>S: call
    S->>D: BEGIN, wait for the locks
    S->>D: requireActiveAdmin
    alt disabled while waiting
      S->>D: ROLLBACK, then DENIED row
      S-->>A: 403
    else still active
      S->>D: write, SUCCESS row, COMMIT
      S-->>A: 200
    end
  end
```

## 7. Transaction and concurrency

- **The second admin check runs after the lock waits.** Right after `BEGIN`, the wait of up to 3 seconds would still be in the gap.
- **It takes no lock,** as in ADR-022. In the last few milliseconds a write may still commit after the admin was disabled. It counts as having come first.
- **This needs `READ COMMITTED`.** At a stricter level the check would see the snapshot from before the wait, so `requireActiveAdmin` throws there and the client gets `500`. Phase 6 must take this into account when it chooses the default.
- **Granting admin and opening an account** both start with `SELECT ... FOR NO KEY UPDATE` on the user, and read the role after getting the lock. Phase 5 must do this.

Raced on PostgreSQL 18.7 with simplified tables, 31 December 2026:

| Who locks the user row | Result |
|---|---|
| Only the grant, `FOR NO KEY UPDATE` | An admin with an account |
| Only the grant, `FOR UPDATE`, held across the insert | An admin with an account: the insert waited, then went ahead |
| Both, account first | A customer with an account; the grant is refused |
| Both, grant first | An admin without an account |

## 8. Failure modes

| Failure | Result |
|---|---|
| Redis stops, hangs or answers late | Each copy of the API decides from its own memory, which has counted every attempt it received. One copy keeps to the limit; with 3 copies, the real limits are up to three times as high |
| Redis comes back empty, or drops counters because its memory is full | The same: each copy still has its own counts. Production must give Redis enough memory |
| The API restarts while Redis is down | Its counters start again from zero |
| Memory is full and Redis then fails or loses its counters | New subjects are refused while Redis fails. Subjects that only Redis counted start again from zero if it loses them |
| Redis is down and a customer probes account ids | Reads are not limited, so neither are their `DENIED` rows. Accepted for the length of an outage |
| An attacker with 6 or more IP addresses | Can block one user's login until about a minute after stopping |
| Many addresses try a leaked list, one email each | Not stopped by these limits |
| Attempts around the end of a counter | Up to twice the limit within a few seconds |
| PostgreSQL is down | Admin routes get `503` |
| `TRUSTED_PROXIES` is missing | The API does not start |
| `TRUSTED_PROXIES` is `none` behind a proxy | All callers share one address and block each other. The README warns about this |

## 9. Tests

| ID | Case | Expected |
|---|---|---|
| B1 | A route with no mark, or with two | The API does not start, and names the route |
| B2 | An unmarked route that the start-up check missed | Refused |
| B3 | Every route of the real API | Matches the list of audiences in the test |
| B4 | A customer on an admin route, and an admin on a customer route | `403` and one `DENIED` row each |
| B5 | An admin whose role was removed or who was disabled, with a valid token | `403` |
| B6 | An admin disabled while a write waits for a lock | `403`, nothing written, one `DENIED` row |
| B7 | Someone else's account, and one that does not exist | Identical responses, one row each with its own reason |
| B7a | `requireOwned` inside an open transaction, for the caller's own account, someone else's and a missing one | Throws before any query, and writes no audit row |
| B8 | A plain account passed where `OwnedAccount` is needed, and a caller where `ActiveAdmin` is needed | Does not compile |
| B9 | Each limit in section 3 | The last allowed attempt passes, the next gets `429` with `Retry-After` |
| B10 | One IP address keeps failing Ada's login | Ada can still log in from another address |
| B11 | Limits for unknown and real emails | Identical |
| B12 | 50 simultaneous logins for one pair | Exactly 5 reach the password check, also when some answers from Redis are late |
| B12a | 5 attempts while Redis answers, then one whose answer is late | The late one gets `429` |
| B12b | 5 attempts, then Redis loses its counters or comes back empty | The next attempt gets `429` |
| B13 | Redis stopped, and Redis that accepts connections but does not answer | Login is still limited; reads work; no request waits longer than the timeout for each counter |
| B14 | The memory limit is reached | Existing counters stay. New subjects: Redis decides alone; without it they get `429` |
| B15 | A forged header: directly, through a proxy, and with `none` | The caller cannot change the counted or stored address |
| B16 | Two IPv6 addresses in one /64 | Share a counter |
| B17 | `admin:grant` and `admin:revoke`, each refusal, and a repeat | As in section 5; old refresh tokens stop working |
| B18 | Grant racing with opening an account, both orders | Never an admin with an account |
| B19 | The API role changes `users.role` | `42501` |
| B20 | `429` on refresh | The cookie is not changed |

B18 opens the account with a test-only function that follows the phase 5 rule.

## 10. Options rejected, and why

See also ADR-024 to ADR-027.

- **Row-level security:** it cannot tell "not yours" from "does not exist", and needs the caller set in every transaction.
- **A limit declared on each route:** one that is forgotten is a hole. `GET` or not is always known.
- **Memory only after a timeout, starting from zero:** the first version. Late answers let up to 10 logins through instead of 5, and B12 failed now and then.
- **A longer timeout:** late answers become rarer, not harmless, and every login waits longer when Redis hangs.
- **A sliding window:** smoother, but keeps more in Redis for little gain at these numbers.
- **A database trigger that refuses accounts for admins:** it would need the same lock, and phase 5 has only one place that opens accounts.

## 11. For later phases

- **Phase 5:** opening an account locks the user row, then reads role and status. One shared wrapper for admin writes records the `DENIED` row after the rollback, so that no service can forget it.
- **Phase 6:** the admin check inside a transaction needs `READ COMMITTED`, or a retry.
- **Phases 8 and 10:** deposits and reversals call `requireActiveAdmin` after taking their locks.
- **Phase 9:** a type for the destination account.
