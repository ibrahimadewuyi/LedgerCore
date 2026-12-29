# LLD: repo-foundation

**Status:** Approved, 29 December 2026. Decisions: ADR-011, ADR-012, ADR-013.

## 1. Requirements

**Functional**

1. One documented command sequence takes a fresh clone to a healthy PostgreSQL 18.7 and Redis.
2. The provisioning script creates the roles below, and running it twice is safe.
3. The role isolation test passes on a laptop and in CI, using the same script.
4. CI runs lint, type checks and tests on every push and pull request.

| Role | Login | Responsibility |
|---|---|---|
| `ledgercore_owner` | Yes, for migrations only | Owns schema objects and runs migrations |
| `ledgercore_api` | Yes | NestJS application access |
| `ledgercore_recon` | No, until phase 14 | Future Go reconciliation service. It exists now because the phase 1 migration grants to it |

**Non-functional**

- Exact versions are pinned for PostgreSQL, Prisma and Node, with a committed lockfile.
- No secrets are committed, and a missing variable stops start-up with a clear error.
- Database and Redis ports are reachable only from the local machine.

**Out of scope:** application tables, NestJS modules, the Go service and deployment.

## 2. Invariants at risk

No financial invariant is involved yet. These are the properties later phases rely on.

| Must hold | Enforced by |
|---|---|
| The app never has owner or superuser rights | Role attributes, proven by the isolation test |
| Local and CI use the same role definitions | One shared provisioning script, which also holds later changes such as enabling `ledgercore_recon` login |
| Tests never pass without a database | An unreachable database fails the run; it never skips |
| Versions do not drift | Exact pins and the lockfile |
| A red check cannot be merged | A GitHub ruleset on `main` requires a pull request and a green `ci` check, with no bypass. Zero approvals are required, because there is one maintainer |

## 3. API

None. This phase has no endpoints.

## 4. Data model: roles and provisioning

There are no application tables. The script manages roles, memberships, database ownership and default privileges (ADR-011).

| Operation | When | Behaviour |
|---|---|---|
| **Provision** (default) | Every setup, CI run and release | Creates missing roles with their first password; checks everything listed below; on any mismatch, lists every difference, changes nothing and fails |
| **Apply** | Run by a person after reading the differences | Corrects what Provision checks. Never changes a password |
| **Rotate password** | Run by a person for one named role | Changes only that password, with statement logging off for that session |

Rules:

1. Provision and Apply each run in one transaction, so a failure leaves no partial change. `CREATE DATABASE` cannot run in a transaction, so the database must already exist: Compose and the CI service create it.
2. Memberships are checked as well as attributes. Membership of `ledgercore_owner` would give the API the owner's power without changing any attribute.
3. The environment must be set explicitly. If it is missing, the script stops. Only `development` gives `ledgercore_owner` the `CREATEDB` attribute.
4. Provision never compares or changes the password of an existing role. It asks for a first password only when it is about to create that login role.

What Provision checks (extended after the first build, approved 29 December 2026):

| Checked | Expected |
|---|---|
| Attributes and memberships of the three roles | As defined in the script |
| Stored settings that reach these roles: per role, per database, and for all roles | None |
| Owner of the `ledgercore` database | `ledgercore_owner` |
| Default privileges of the three roles | PostgreSQL's built-in defaults with only `PUBLIC` execute on functions removed; any other change is a difference |

- **Why settings matter:** on 18.7, `ALTER ROLE ... SET session_replication_role = 'replica'` stopped ordinary triggers and deferred constraint triggers from firing for a role that was still not a superuser. An attribute check cannot see this.
- **First run:** the database owner and default privileges are set only in the run that creates `ledgercore_owner`. After that they are checked, never silently reset.
- **Settings for all roles** (`ALTER ROLE ALL SET`) can affect other projects on the server. Apply reports them and fails; an administrator removes them by hand.

Accepted limits: the script needs a superuser, which many managed PostgreSQL services do not offer (revisit in phase 18). Development tools have known `npm audit` findings (revisit in phase 2).

Known limit: a wrong attribute is found only when the script runs. Phase 2 should consider having the API check its own role at start-up.

## 5. Files and responsibilities

| Path | Responsibility |
|---|---|
| `infra/docker-compose.yml` | PostgreSQL 18.7 and Redis, bound to localhost. PostgreSQL's volume is at `/var/lib/postgresql`; Redis keeps nothing on disk |
| `db/provision/` | One command with `provision`, `apply` and `rotate-password` |
| `db/test/` | Tests T1 to T16 |
| `package.json`, `package-lock.json`, `.nvmrc` | Workspace, exact pins, Node version |
| `.env.example` | Variable names with no real values |
| `.github/workflows/ci.yml` | The CI sequence below |
| `README.md` | Setup commands from a fresh clone |

The scripts run the `psql` inside the PostgreSQL image, so client and server versions always match.

## 6. Sequence

```mermaid
sequenceDiagram
    participant CI
    participant S as Provision script
    participant PG as PostgreSQL 18.7
    CI->>PG: start with the project Compose file
    CI->>S: provision
    S->>PG: BEGIN, take advisory lock
    S->>PG: read roles and memberships
    alt existing role differs
        S->>PG: ROLLBACK
        S-->>CI: list differences, exit non-zero
    else roles missing or correct
        S->>PG: create missing roles, set baseline, COMMIT
        CI->>PG: run tests
    end
```

CI uses the project's Compose file, not the separate service definitions in the specification, so laptop and CI cannot drift apart.

## 7. Transaction and concurrency

Two provisioning runs may overlap. Observed on PostgreSQL 18.7 on 29 December 2026:

| Case | Result for the second run |
|---|---|
| No lock, first run still open | Waits on the first transaction, then fails with `23505` on `pg_authid_rolname_index` |
| No lock, first run already committed | Fails at once with `42710` |
| Advisory lock taken first | Waits, sees the role, continues to the checks |

PostgreSQL alone keeps the state correct. The lock makes the second run succeed instead of failing for no useful reason.

- Provision, Apply and Rotate password first take `pg_advisory_xact_lock` with one shared key. It is released on commit, rollback or disconnect.
- Advisory locks are per database: a session in another database obtained the same key. Every run must therefore connect to the `ledgercore` database.
- The lock and the role check are separate statements under `READ COMMITTED`, so the check takes a new snapshot after the wait.
- There are no automatic retries.

Why the isolation level matters, observed on 18.7. A balance changes from 100 to 20 while a second transaction waits:

| Lock type | `READ COMMITTED` | `REPEATABLE READ` |
|---|---|---|
| Advisory lock, then read | Reads 20 | **Reads 100: stale, with no error** |
| Row lock (`FOR UPDATE`) | Reads 20 | Fails with `40001` |

## 8. Failure modes

| Failure | Result |
|---|---|
| Environment name or connection variable missing | Stops before connecting and names the variable |
| First password missing while a login role must be created | Stops after connecting and names the variable; nothing is created |
| Database missing or unreachable | Fails; tests fail, never skip |
| Existing role differs from the script | Provision lists every difference, changes nothing and fails |
| Crash before commit | Everything rolls back; run again |
| Connection lost during commit | Outcome unknown; run again, because Provision is repeatable |
| Rotation succeeds but the new password is not stored | New connections fail; rotate again as administrator |

## 9. Tests

| ID | Case | Expected |
|---|---|---|
| T1 | `ledgercore_api` attributes and memberships | No special rights; not a member of the owner role |
| T2 | API role on a `SELECT`-only probe table | `SELECT` succeeds; `INSERT` fails with `42501` |
| T3 | `ledgercore_recon` tries to log in | Refused |
| T4 | Provision twice | Second run succeeds and changes nothing |
| T5 | API role is made superuser, then Provision | Fails, names the difference, role unchanged |
| T6 | API role is made a member of the owner, then Provision | Fails and names the membership |
| T7 | Apply after T5 or T6 | Corrected; password unchanged |
| T8 | Two Provision runs at once on a server with no roles | Both succeed |
| T9 | Environment name missing | Fails without connecting |
| T10 | Owner creates a function | API role cannot execute it (`42501`) |
| T11 | Rotate a password with a recognisable value | New one works, old one fails, value absent from server logs |
| T12 | Recreate the PostgreSQL container | Data survives |
| T13 | A setting is stored for the API role, for the database, or for all roles, then Provision | Fails and names the setting, changes nothing. Apply removes the first two and refuses the third |
| T14 | The database owner is changed, then Provision | Fails, owner unchanged; Apply corrects it |
| T15 | A default privilege grants access, or the function baseline is missing, then Provision | Fails and names it; Apply corrects it |
| T16 | Provision without first passwords | Succeeds when the roles exist; fails naming the variable, with nothing created, when a login role is missing |

Tests that alter roles use their own temporary PostgreSQL server, because roles are shared across a whole server.

## 10. Options rejected, and why

See ADR-011, ADR-012 and ADR-013. Also rejected here:

- **Silently correcting a changed role:** hides evidence that something happened.
- **Leaving a changed role alone:** the API could stay superuser with every check passing.
- **No advisory lock:** state stays correct, but overlapping runs fail for no useful reason.
- **Private repository without enforced checks:** merging a red check would be prevented only by habit.
