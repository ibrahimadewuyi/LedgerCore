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
```

For a laptop, set `LEDGERCORE_ENV=development`. Generate each password with
`openssl rand -hex 24`. `.env` is ignored by git.

PostgreSQL listens on `127.0.0.1:55432`, not 5432, because another PostgreSQL often uses that port.
Change `POSTGRES_HOST_PORT` or `REDIS_HOST_PORT` in `.env` if a port is taken.

`npm run infra:down` stops both services. PostgreSQL keeps its data; Redis does not, because it stores
nothing on disk.

## Checks

```sh
npm run lint
npm run typecheck
npm test
```

The tests need only Docker running. They start their own temporary PostgreSQL servers and do not
touch the one from `infra:up`. If a test run is killed, its containers and volumes may remain; their
names start with `lc-test-`.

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
