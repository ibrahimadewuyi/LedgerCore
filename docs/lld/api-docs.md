# LLD: API docs

**Status:** Approved, 2 January 2027. Decision: ADR-031.

## 1. Requirements

- In development, `/docs` shows every route, who may call it, its body and its replies, and can call it with an access token.
- In `ci` and `production`, the page does not exist and its package is not needed.

Out of scope: documentation for clients (phase 18), and a list of every error code for every route; those are in the LLDs.

## 2. Invariants at risk

| Invariant | Enforced by |
|---|---|
| Every route has a guard, except those marked `@Public()` | The page passes by the guards, so it is added only in development |
| The page says what the API does | Bodies come from the validating schemas; tests compare routes and replies |
| Production installs no development package | One file imports Swagger, and it is loaded with a dynamic `import()` |

## 3. API

| Route | In development | Otherwise |
|---|---|---|
| `GET /docs`, with its scripts and styles | The page | `404` |
| `GET /docs-json` | The OpenAPI 3.1 document | `404` |

`/docs-yaml` is switched off: nobody needs it.

- **Access:** each route is labelled Public, Customer or Admin from its mark. Customer and Admin routes ask for the access token. The page does not store the token after a reload.
- **Bodies:** `z.toJSONSchema(schema, { io: 'input' })`, so they show what the caller may send, not what it becomes. Each body has a realistic example, because Swagger would otherwise invent unreadable values from the patterns. The example password is an obvious placeholder.
- **Replies:** the success statuses with their bodies, including both `200` and `201` for `POST /accounts`, and `503` for `GET /health/ready`. Every other status shares one error body.

## 4. Data model

No change.

## 5. Classes and interfaces

- `api-docs/api-docs.ts` is the only file that imports `@nestjs/swagger`. It exports `addApiDocs(app)`.
- It holds one table with an entry per route, such as `'POST /accounts'`: a summary, the body's schema with an example, and the replies' schemas. Swagger finds the routes and the path parameters itself.
- `addApiDocs` throws if a route has no entry, or an entry has no route.
- The schemas for opening an account and for an admin's reason are exported, so that the table can use them. The schemas of replies must match the TypeScript types that the services return, or the code does not compile.
- `createApp` calls it, and only then loads the file, when `environment` is `development`.

## 6. Sequence

1. `createApp` builds the application.
2. In development only, it imports `api-docs.ts`, which builds the document and adds the page.
3. The API listens.

## 7. Transaction and concurrency

None.

## 8. Failure modes

| Failure | Result |
|---|---|
| A route has no description | In development the API does not start; the test fails in CI |
| The package is missing in production | No effect: it is never loaded |
| The package is missing in development | The API does not start, and the log says why |
| `LEDGERCORE_ENV=development` on a public server | The page is public. It shows no data, and the routes keep their guards |

## 9. Tests

| ID | Case | Expected |
|---|---|---|
| S1 | `/docs` and `/docs-json` in development | `200` |
| S2 | The same, and the page's scripts, in `ci` and `production` | `404` |
| S3 | Source files that import `@nestjs/swagger` | Only `api-docs.ts`, which nothing imports statically |
| S4 | The compiled API in `production` without the package installed | Starts |
| S5 | A route without an entry, and an entry without a route | `addApiDocs` throws and names it |
| S6 | Each route's label and whether it asks for a token | As its mark says |
| S7 | The body of each route that takes one | Accepts a body that the API accepts, and refuses an unknown property |
| S8 | A real success reply of each route | Matches its described status and schema, with no extra field |
| S9 | The document | Valid OpenAPI 3.1 |
| S10 | The example of each route that takes a body | There is one, and the real API accepts it |

## 10. Options rejected, and why

See ADR-031.

## 11. Dependencies

- `@nestjs/swagger` 12.2.0, exact, as a development dependency of `apps/api`.
- `"scarfSettings": { "enabled": false }` in the root `package.json`. npm 12 blocks install scripts by default, but older versions run them.
