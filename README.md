# LedgerCore

A double-entry, idempotent financial transaction API. The build order is in
[docs/roadmap.md](docs/roadmap.md), decisions are in [docs/adr](docs/adr) and designs in
[docs/lld](docs/lld).

## Setup

You need Docker and the Node version in `.nvmrc`.

```sh
npm ci
cp .env.example .env      # then fill in every blank value
npm run infra:up          # PostgreSQL 18.7 and Redis, healthy when this returns
npm run db:provision      # creates the database roles
npm run db:migrate        # creates the schema, as ledgercore_owner
```

For a laptop, set `LEDGERCORE_ENV=development`. Generate each password with
`openssl rand -hex 24`. Three URLs repeat a password from the same file: `MIGRATION_DATABASE_URL` the
owner's, `API_DATABASE_URL` the API role's and `REDIS_URL` the Redis one. `npm run api:generate-key` prints the line
for `JWT_PRIVATE_KEY`. `.env` is ignored by git.

PostgreSQL listens on `127.0.0.1:55432`, not 5432, because another PostgreSQL often uses that port.
Change `POSTGRES_HOST_PORT` or `REDIS_HOST_PORT` in `.env` if a port is taken.

`npm run infra:down` stops both services. PostgreSQL keeps its data; Redis does not, because it stores
nothing on disk.

If your database is older than the API, add the new variables from `.env.example` to `.env`, then run
`npm run db:apply` once, because `ledgercore_owner` no longer has `CREATEDB`, and `npm run db:migrate`. Until the newest
migration is applied, `GET /health/ready` fails. The one for accounts fails if a user already
has two open accounts in one currency. The error says only that the transaction is aborted. No data changes, but the
migration is recorded as failed: close the extra account, mark it as rolled back (see [Database schema](#database-schema)), then
migrate again.

## API

```sh
npm run api:build         # generates the Prisma client and compiles apps/api
npm run api:start         # reads .env; stop it with Ctrl+C
curl -i http://127.0.0.1:3000/health/ready
```

| Variable | Value |
|---|---|
| `LEDGERCORE_ENV` | `development`, `ci` or `production` |
| `API_HOST` | The address to listen on. `127.0.0.1` accepts only this machine; a container needs `0.0.0.0` |
| `API_PORT` | The port to listen on |
| `API_DATABASE_URL` | A `postgresql://` URL for `ledgercore_api` |
| `REDIS_URL` | A `redis://` URL |
| `TRUSTED_PROXIES` | The proxies in front of the API: IP addresses or networks separated by commas, or `none` |
| `JWT_PRIVATE_KEY` | The Ed25519 key that signs access tokens, from `npm run api:generate-key` |
| `JWT_ISSUER`, `JWT_AUDIENCE` | Names written into each access token and required when it is checked |

All are required. The API stops at once, and names the problem, if one is missing or invalid or if the
database role or settings are wrong. If PostgreSQL is only unreachable, it starts and keeps trying.

- `GET /health/live` passes while the process responds.
- `GET /health/ready` passes when the database is usable and has this version's migration. Without Redis it
  still passes, and reports `degraded`. The reason for a failure is in the log, not in the response.

**Do not use `TRUSTED_PROXIES=none` behind a proxy or load balancer.** Every request would then seem to come from
the proxy: all callers share one address, block each other's logins, and the audit log records the wrong address.
The API cannot notice this. If the proxies' addresses change, change the setting too.

Every route is marked `@Public()`, `@CustomerOnly()` or `@AdminOnly()`, and the API does not start if one is not.
All but the public ones need `Authorization: Bearer <access token>`.

| Endpoint | What it does |
|---|---|
| `POST /auth/register` | Creates a user from `email` and `password`, which has 12 to 128 characters |
| `POST /auth/login` | Returns an `accessToken` for 15 minutes and sets the refresh cookie |
| `POST /auth/refresh` | Exchanges the cookie for a new access token and a new cookie. Each cookie works once |
| `POST /auth/logout` | Ends this login. An access token already issued works until it expires |

A `409` from refresh means that another request has just used the same cookie: try again after a second. The
cookie is `Secure`, so some clients do not send it over plain `http`.

Too many requests give `429` with `Retry-After`. The limits per minute are constants in
`apps/api/src/rate-limit/limits.ts`.

- **Logins, registrations, refreshes and a signed-in user's writes** are counted in the API's own memory and in Redis,
  and the higher count decides. Without Redis, each copy of the API keeps the limits alone, so several copies allow
  more in total.
- **A signed-in user's reads**, meaning `GET` only, are counted in Redis only, and are allowed while it is down or slow.
- **Not counted:** logout, the health checks, a login or registration whose body is malformed, a refresh whose
  cookie is missing or unknown, and a request that gets `401` because it has no valid token.

In production, give Redis enough memory: when it is full, it may drop counters early.

### API docs in development

With `LEDGERCORE_ENV=development`, and only then, `http://127.0.0.1:3000/docs` lists every route, its body and its
replies, and can call them. In `ci` and `production` the page does not exist.

1. Call `POST /auth/register`, then `POST /auth/login`, with **Try it out**. The examples work as they are. Registering
   the same email a second time gives `409`: log in, or choose another email.
2. Copy the `accessToken` from the reply, choose **Authorize** and paste it. Do not type `Bearer`.
3. Call any route marked `Customer`, or `Admin` if the user is one. Reloading the page forgets the token.

`/docs-json` is the same as an OpenAPI 3.1 document. A new route needs an entry in `apps/api/src/api-docs/api-docs.ts`;
without one, the API does not start in development and a test fails.

### Accounts

| Endpoint | Who | What it does |
|---|---|---|
| `POST /accounts` | Customer | Opens an account in `currency`: `201`. If one is already open in that currency, returns it: `200` |
| `GET /accounts` | Customer | Lists the caller's accounts with their balances, closed ones too, oldest first |
| `GET /accounts/:id` | Customer | Returns one of them |
| `POST /admin/accounts/:id/freeze`, `/unfreeze`, `/close` | Admin | Changes the status. Needs a `reason` |

```sh
curl http://127.0.0.1:3000/accounts -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"currency":"NGN"}'
# {"id":"…","accountNumber":"7719203358","status":"ACTIVE","currency":"NGN","minorUnit":2,"balanceMinor":"0"}
```

- `balanceMinor` is a string in the smallest unit, and `minorUnit` is the number of decimals: `"5000000"` with 2 is
  50,000.00. Do not parse it as a JavaScript number.
- Repeating an admin action is safe: it returns `"changed": false`.
- A frozen account must be unfrozen before it can be closed. Closing needs a zero balance and is permanent.
- Do not put personal data in a `reason`: the audit log keeps it, as `adminReason`, and cannot be deleted.

### Admins

Registration creates customers only. To make a registered user an admin, or to undo it:

```sh
npm run admin:grant -- ada@example.com
npm run admin:revoke -- ada@example.com
```

Both connect as `ledgercore_owner`, through `MIGRATION_DATABASE_URL`, and end the user's logins. A user who has an
account, open or closed, cannot become an admin. Repeating a command changes nothing.

Logs are JSON lines on standard output. They never contain passwords or tokens, or a
database error's text, only its SQLSTATE and constraint name.

## Checks

```sh
npm run lint
npm run typecheck
npm test
npm run audit:runtime     # high and critical findings in runtime packages; needs the network
```

The first three also generate the Prisma client into `generated/`, which is not committed, and `npm test`
compiles the API. Run the tests through `npm test`, not `npx jest`: the Prisma client needs a Node flag that
the script sets.

The tests need only Docker running. They start their own temporary PostgreSQL servers and do not
touch the one from `infra:up`. If a test run is killed, its containers and volumes may remain; their
names start with `lc-test-`.

## Database schema

`db/migrations` holds hand-written SQL, and `db/schema.prisma` is the model the API uses.

| Command | What it does |
|---|---|
| `npm run db:migrate` | Applies new migrations with `prisma migrate deploy`, connected through `MIGRATION_DATABASE_URL` |
| `npm run db:snapshot` | Rewrites `db/schema.snapshot.sql` from a temporary server. Run it after changing a migration and review the difference. Tests and CI only compare |

- Do not use `prisma migrate dev`. It misreads the enum defaults and would drop them.
- Start each migration file with `BEGIN;` and end it with `COMMIT;`. If a statement cannot run in a
  transaction, give it its own file with a line that starts with `-- no-transaction:` and says why.
- After adding a migration, set `apps/api/src/health/required-migration.ts` to its name.
- A migration must not break the API version already running. Removing a column takes two releases: stop
  using it, then drop it.
- Never edit a migration that has been applied outside your laptop. Add a new one.
- If a migration fails, nothing from its file is kept. Fix the file, run
  `node --env-file=.env node_modules/prisma/build/index.js migrate resolve --rolled-back <name>` and
  migrate again. Prisma reports only "current transaction is aborted"; the real error is in the server
  log (`docker logs ledgercore-postgres-1`).

## Database roles

`db/provision/sql/desired-roles.sql` defines the roles. Three operations manage them, and each needs
the administrator account from `.env`, which must be a superuser.

| Command | What it does |
|---|---|
| `npm run db:provision` | Creates missing roles and checks everything else. On any difference, lists them all, changes nothing and fails. Safe to repeat |
| `npm run db:apply` | Corrects those differences. Run it only after reading them. Never changes a password |
| `npm run db:rotate-password -- <role>` | Changes the password of `ledgercore_owner` or `ledgercore_api` |

Provision checks role attributes, memberships, stored settings (`ALTER ROLE ... SET`,
`ALTER DATABASE ... SET`), the database owner and default privileges. Apply corrects all of them except
settings stored for all roles (`ALTER ROLE ALL SET`). Those can affect other projects on the server, so
it refuses and an administrator removes them by hand.

Rotation reads the new password from the environment, so it stays out of your shell history:

```sh
read -rs LEDGERCORE_NEW_PASSWORD && export LEDGERCORE_NEW_PASSWORD
npm run db:rotate-password -- ledgercore_api
unset LEDGERCORE_NEW_PASSWORD
```

Then store the new password in `.env`. Provision needs `LEDGERCORE_OWNER_PASSWORD` and
`LEDGERCORE_API_PASSWORD` only when it creates those roles, and never changes the password of an
existing role.
