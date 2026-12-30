# ADR-011: Database access provisioning

**Status:** Accepted, 29 December 2026

ADR-001 to ADR-010 are the proposals in the specification.

## Context

The specification creates roles inside the baseline migration. Roles belong to the PostgreSQL cluster, not to one database, so replaying that migration in Prisma's shadow database should fail. The migrating role would also need `CREATEROLE`. The specification does not script an owner role, and its CI example migrates as superuser, which hides missing privileges.

## Decision

1. Roles are infrastructure. One repeatable SQL script, run by an administrator through `psql`, creates them on laptops, in CI and in production.
2. Passwords are never in the script or the repository. They come from the git-ignored `.env`, a throwaway CI value, or a production secret store.
3. Migrations run as `ledgercore_owner`, never as superuser. It gets `CREATEDB` in development only, for the shadow database. *(Superseded 30 December 2026: `prisma migrate dev` is not used, so it no longer gets `CREATEDB` in any environment. See `docs/lld/api-skeleton.md`, section 11.)* The environment must be set explicitly and is never inferred.
4. Default privileges establish a restrictive baseline; migrations explicitly grant what each object requires. Default privileges never grant access.
5. The baseline removes the default right of `PUBLIC` to execute new functions, for all schemas.
6. The first CI test connects as `ledgercore_api` to a real PostgreSQL and checks that:
   - the role is not a superuser, cannot create roles or databases, and is not a member of the owner role;
   - on a probe table with only `SELECT` granted, `SELECT` succeeds and `INSERT` fails with exactly `42501`.
7. Provisioning stops on any mismatch and changes nothing. It checks role attributes, memberships, stored settings, database ownership and default privileges. Correcting a role (Apply) and rotating a password are separate, deliberate operations, and Apply never changes a password.

## Alternatives

- **Roles in migrations:** wrong scope and too much privilege for the owner.
- **Docker init script:** runs only on an empty volume and does not cover production.
- **Terraform:** suits production, but is too much for a few roles.
- **Broad default grants:** a forgotten `REVOKE` leaves a new append-only table writable, with no error.

## Consequences

- A forgotten grant fails at once with `42501` instead of silently allowing access.
- Setup has one extra step, and migrations fail if it was skipped.
- Table and permission changes are reviewed in the same diff.
