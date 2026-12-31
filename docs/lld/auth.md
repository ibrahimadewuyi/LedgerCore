# LLD: auth

**Status:** Approved, 30 December 2026.

## 1. Requirements

- A person can register, log in, stay logged in, and log out.
- A refresh token works once. If a used one comes back, the thief and the user both lose access.
- Every later endpoint can trust who is calling.

Out of scope: rate limits, role checks, creating the first admin and disabling users (phase 4 and later); password reset and email verification.

## 2. Invariants at risk

| Rule | Enforced by |
|---|---|
| A family has at most one live refresh token | `refresh_tokens_one_live_per_family_uidx`, and the lock on the user row |
| A revocation catches every token in the family | The same lock, taken before the tokens are read |
| A revocation commits although the request is refused | The transaction returns a result; the `401` is thrown after `COMMIT` |
| A revocation always has its audit row | `recordSuccess` in the same transaction |
| Login does not reveal whether an email has an account | The same response, and an Argon2id check in every case |
| Nobody registers as an admin | No grant on `role`, and unknown properties are refused |
| Passwords and tokens are never stored or logged | Only the Argon2id hash and the token's SHA-256 are kept |

## 3. API

| Endpoint | Success | Refusals |
|---|---|---|
| `POST /auth/register` | `201` with the user's id and email | `400 VALIDATION_FAILED`, `409 EMAIL_TAKEN` |
| `POST /auth/login` | `200` with an access token, and the refresh cookie | `400`, `401 INVALID_CREDENTIALS` |
| `POST /auth/refresh` | `200` with an access token, and a new refresh cookie | `401 INVALID_REFRESH_TOKEN`, `409 REFRESH_ALREADY_USED` |
| `POST /auth/logout` | `204`, also for a missing or unknown token, and the cookie is cleared | `503` if PostgreSQL is down; the cookie stays, so logout can be repeated |

**Known gap:** `409 EMAIL_TAKEN` tells anyone whether an email has an account. Closing it needs email verification, which is required before real users.

Also:

- Registering does not log the person in.
- The refresh token travels only in a cookie: `HttpOnly`, `Secure`, `SameSite=Strict`, `Path=/auth`. The access token is in the response body. Responses have `Cache-Control: no-store`.
- `409` on refresh leaves the cookie alone, because it may already hold the new token. It sends `Retry-After: 1`.
- Validation errors name the fields and never repeat their values.
- Emails are trimmed, lowercased and limited to ASCII, so JavaScript and PostgreSQL agree on what lowercase means.
- Passwords have 12 to 128 characters, with no composition rules.

## 4. Data model

No migration. The baseline's tables and grants are enough:

- `users`: the API inserts `email` and `password_hash`; the database sets `role` and `status`.
- `refresh_tokens`: the API updates only `used_at`, `revoked_at` and `replaced_by_id`.
- `FOR NO KEY UPDATE` on `users` needs `UPDATE` on one column, which the API has.

A new refresh token keeps the expiry of the one it replaces. The user logs in at least every 30 days. Otherwise a stolen token could be renewed for ever if the user never returns.

## 5. Classes and interfaces

```mermaid
classDiagram
  class AuthController
  class AuthService { +register() +login() +refresh() +logout() }
  class PasswordHasher { +hash() +verify() +verifyDummy() +needsRehash() }
  class RefreshTokens { +lockUser(tx, userId) +issue(tx) +rotate(tx) +revokeFamily(tx) }
  class AccessTokens { +sign(user) +verify(token) }
  class AccessTokenGuard
  AuthController --> AuthService
  AuthService --> PasswordHasher
  AuthService --> RefreshTokens
  AuthService --> AccessTokens
  AuthService --> TransactionRunner
  AuthService --> AuditService
  AccessTokenGuard --> AccessTokens
```

- **Access token:** a JWT valid for 15 minutes with `sub`, `role`, `iss`, `aud`, `exp`, `iat` and `jti`. The algorithm, issuer and audience are fixed when it is checked.
- **Refresh token:** 256 random bits, valid for 30 days, stored as SHA-256. A slow hash is unnecessary, because random tokens cannot be guessed.
- **Dummy hash:** created at start-up with the current Argon2id settings, so it takes as long as a real one.

Also:

- `AccessTokenGuard` covers every route. Only routes marked `@Public()` work without a token, so a forgotten mark blocks callers and does not let them in.
- Tokens are signed with Ed25519. New required settings: `JWT_PRIVATE_KEY`, `JWT_ISSUER` and `JWT_AUDIENCE`. The public key is derived from the private one. A script generates a key. Replacing the key logs nobody out for long: clients refresh.
- Argon2id starts at 19 MiB, 2 iterations and parallelism 1. One check took 21 ms on the development laptop. A login with an older setting stores a new hash.
- At most 4 password checks run at once and 40 wait; beyond that the API returns `503`. Forty at once took about 320 ms in total.
- Packages: `@node-rs/argon2` 2.2.2 and `jose` 6.3.1, pinned exactly.

## 6. Sequence: a reused token

```mermaid
sequenceDiagram
  participant C as Client with R1
  participant S as AuthService
  participant D as PostgreSQL
  C->>S: refresh with R1
  S->>D: find R1 by hash, only to learn the user
  S->>D: BEGIN, lock the user row
  S->>D: read R1 again
  alt not used
    S->>D: mark R1 used, insert R2, COMMIT
    S-->>C: 200, cookie R2
  else used within 10 seconds
    S->>D: COMMIT, nothing changed
    S-->>C: 409, cookie unchanged
  else used earlier
    S->>D: revoke the family, insert the audit row, COMMIT
    S-->>C: 401, cookie cleared
  end
```

An unknown, expired or revoked token gets `401`. Reuse is checked before expiry, and a token of an already revoked family changes nothing.

## 7. Transaction and concurrency

- **Order: the user row first, then tokens.** Refresh, revoke, login and logout all start with `SELECT ... FOR NO KEY UPDATE` on the user. So must any later operation that disables a user or changes a password.
- **Why not lock only the token.** Raced on PostgreSQL 18.7 with a simplified table, 30 December 2026: at `READ COMMITTED`, a revocation waited for a running refresh and then missed the token that refresh had just inserted. It stayed live, with no error. With the user locked first, none stayed live.
- **Why not `FOR UPDATE`.** It would make every insert that refers to the user wait, including transfers.
- **Isolation:** these transactions need `READ COMMITTED`, so the read after the lock sees the latest rows. If phase 6 changes the default, they must ask for it explicitly.
- **Time:** the 10 seconds are measured by the database's clock, not the API's, and at the moment of the check, not at the start of the transaction.
- **Password hashing runs before the transaction,** so it holds no lock or connection. After locking, login checks that the user is still active and the hash is the one it verified. If the hash has changed, login starts again once, from reading the user: another login may only have stored the same password with newer settings. If it changes a second time, the client gets `401`.

### How far the access token is trusted

- **Reads of the caller's own data** trust the token for up to 15 minutes. This also holds after logout.
- **Moving money** reads the user's status inside the same transaction, before the posting.
- That is an ordinary read without a lock. If the user is disabled a moment later, the transfer counts as having come just before. No rule about money is broken, unlike a deposit into a closed account. A lock would make payments wait for refreshes.
- Every admin action, including reads, checks the status and role in the database.

This phase records these rules. The features that move money or serve admins apply them.

## 8. Failure modes

| Failure | Result |
|---|---|
| The reply with R2 is lost | The client still has R1: `409` for 10 seconds, then the family is revoked. The user logs in again. It is recorded as reuse although nobody stole anything |
| Crash before `COMMIT` | Nothing changed; R1 still works |
| Two logins while the Argon2id settings are being raised | Both succeed. The second one checks the password again, against the new hash |
| Two registrations with one email | One `201`, one `409` |
| Connection lost during `COMMIT` | `500`. A retry with the old token follows the first row |
| The signing key is missing or invalid | The API does not start |
| PostgreSQL is down | `503`. Reads that need only the token still pass the guard |

### Audit rows

The IP address and user agent columns stay empty in this phase. Behind a proxy, the API would record the proxy's address, and audit rows cannot be corrected. Phase 4 decides which proxy to trust.

| Event | Written with |
|---|---|
| Registration, login, logout, family revoked | `recordSuccess` |
| Wrong password, disabled user, unknown email | `recordRefusal` |

- For an unknown email the typed text is not stored, because it may be a password.
- Successful refreshes, `409`s and unknown refresh tokens are not audited, only logged. The audit table cannot be cleaned up.

## 9. Tests

| ID | Case | Expected |
|---|---|---|
| A1 | Register, log in, refresh, log out | Works; the old refresh token is refused after logout. The access token from login and from refresh names the right user and role, for a customer and an admin |
| A2 | Register with `role`, or a taken email in other letter case | `400`; `409` |
| A3 | Two simultaneous registrations with one email | One `201`, one `409`, one user |
| A4 | Unknown email, wrong password, disabled user | Identical responses, and each runs exactly one Argon2id check with the same settings |
| A5 | Two simultaneous refreshes with one token | One `200`, one `409`; one live token; the new one works |
| A6 | Reuse after 10 seconds (D-5) | `401`, every token of the family revoked, one audit row; other logins of the user still work |
| A7 | Reuse racing with a refresh of the newest token, both orders | No live token remains |
| A8 | Logout or disabling racing with a refresh or a login | No live token remains |
| A9 | The audit insert fails during a revocation | Neither the revocation nor the row is saved, and the client gets `500` |
| A10 | A transfer's foreign key check during a refresh | Does not wait |
| A11 | Access tokens: expired, wrong key, issuer or audience, `alg: none`, another algorithm | `401` |
| A12 | Every route without `@Public()` and without a token | `401` |
| A13 | A new token's expiry | Equal to that of the one it replaced |
| A14 | Cookie attributes, and the cookie after `409` | As in section 3; not changed |
| A15 | Passwords and tokens in rows, logs and responses | Nowhere, except the tokens given to their owner. A password hash appears only in `users.password_hash` |
| A16 | More password checks than the limit | Extra ones get `503`; health checks keep answering |
| A17 | The hash changes while a login waits for the lock: same password with newer settings, and a different password | `200`; `401` with one audit row |

A test disables a user as the database owner, because the API has no grant for it yet.

## 10. Options rejected, and why

See also ADR-021 to ADR-023.

- **Revoking on every repeat:** two tabs would log an honest user out.
- **Issuing another token during the grace period:** one token would have two successors, and a theft could go unnoticed.
- **Returning the same successor again:** kinder after a lost reply, but anyone with the extra key and one old token could work out later ones.
- **`recordRefusal` for a revocation:** a crash could leave a revocation that nothing explains.
- **Checking the database on every request:** each read would cost a query for a gap of at most 15 minutes.

## 11. Added to the roadmap

- **Before real users:** email verification, breached-password screening and password reset.
- **Later:** removing expired refresh tokens needs a cleanup job and a `DELETE` grant.
