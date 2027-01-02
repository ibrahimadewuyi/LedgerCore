# ADR-031: API docs in development only, generated from the zod schemas

**Status:** Accepted, 2 January 2027.

## Context

Developers want a page that lists the routes and can call them. Swagger adds its page straight to Express, so the access token guard, the role guard and the start-up check of every route do not see it. Observed: `/docs` answered `200` without a token while `/accounts` gave `401`. Our controllers take `body: unknown` and validate it with zod, so Swagger cannot work out the bodies by itself.

## Decision

- The page exists only when `LEDGERCORE_ENV` is `development`. That setting is required and never inferred.
- `@nestjs/swagger` is a development dependency. Only one file imports it, and that file is loaded only in development.
- Request bodies come from the zod schemas that validate them. Replies, which have no schema yet, are described in the same file and checked against real replies in tests.

## Alternatives

- **Swagger decorators on the controllers.** The usual way in NestJS, but it describes each body a second time, and production would need the package.
- **A setting of its own, such as `API_DOCS`.** It could be left on in production by mistake.
- **A page behind an admin login.** Useful later perhaps, but it needs a login page. Phase 18 decides how clients get the documentation.

## Consequences

- A new route without a description fails a test.
- A rule that zod cannot express in JSON Schema, such as "the decoded value is an email address", is missing from the page.
- `swagger-ui-dist` installs `@scarf/scarf`, whose install script reports usage to another company. We switch it off in `package.json`.
