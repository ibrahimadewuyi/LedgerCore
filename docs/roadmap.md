# LedgerCore roadmap

The build order for LedgerCore: 19 phases, each with one main idea, one LLD (`docs/lld/<feature>.md`) and one `feat/<feature>` branch. It refines the 13-week roadmap in section 19 of the [specification](LedgerCore_Technical_Architecture_and_Database_Design.docx).

Each phase starts with `/design <feature>` and is built only after `/build <feature>`. Update the status column as phases move: Not started, Designing, Building, Done.

Two ordering decisions, made on 26 December 2026:

- **Idempotency is built before any money endpoint.** The spec puts it after them, in weeks 7-8.
- **The schema arrives as one full baseline migration**, as in the spec.

## Phases

INV, OD and scenario IDs (C-1, D-3 and so on) are the spec's own.

### A. Foundation

| # | Feature | Main thing to learn | Decide first | Done when | Status |
|---|---|---|---|---|---|
| 0 | `repo-foundation`: git, npm workspace, Compose, role provisioning, CI skeleton | What CI must prove | Decided: OD-02 (ADR-012), OD-11 (ADR-013) | Compose is healthy; CI is green with the role isolation test from ADR-011 | Done |
| 1 | `db-baseline`: 14 tables, checks, triggers, grants, seed | Which layer enforces which rule; deferred triggers | Decided: OD-03 (ADR-014), OD-04 (ADR-015), OD-10 (ADR-016) | Migration applies to an empty database; every constraint, trigger and grant has a negative test | Done |
| 2 | `api-skeleton`: config, Prisma, request id, errors, health, `AuditModule` | Audit in the same transaction, or a separate one for denials | Decided: ADR-018, ADR-019, ADR-020 | API runs as `ledgercore_api`; readiness fails without PostgreSQL | Done |

### B. Identity and accounts

| # | Feature | Main thing to learn | Decide first | Done when | Status |
|---|---|---|---|---|---|
| 3 | `auth`: register, login, refresh, logout | Refresh rotation as a concurrency problem | Decided: ADR-021, ADR-022, ADR-023 | D-5 passes, including two simultaneous refreshes | Done |
| 4 | `access-control`: roles, ownership, rate limits | 404 or 403; what happens when Redis is down | Decided: OD-12 (ADR-025), ADR-024, ADR-026, ADR-027 | Role and ownership guards tested; limits have a fallback | Done |
| 5 | `accounts`: open, list, balance, freeze, close | Trigger provisioning; status changes racing with postings | Decided: ADR-028, ADR-029, ADR-030 | Users see only their own accounts; closing a funded account is refused | Not started |

### C. Moving money

| # | Feature | Main thing to learn | Decide first | Done when | Status |
|---|---|---|---|---|---|
| 6 | `ledger-core`: money type, `LedgerModule`, lock order, transaction retry | Double-entry, lock ordering, retry from BEGIN | OD-01 (provisional) | U-1 and U-3 pass; projections equal entries after every suite | Not started |
| 7 | `idempotency`: key claim, request hash, stored result | Why the key commits with the money | OD-05, OD-06 | U-2, D-1 and D-2 pass against a test-only operation | Not started |
| 8 | `funding`: deposits and withdrawals | Clearing accounts; external references (INV-13) | OD-08 | Worked examples 1 and 3 pass; one reference credits once | Not started |
| 9 | `transfers` | Overdraft races; opposing transfers | – | Example 2, I-1, I-2, C-1 and C-2 pass | Not started |
| 10 | `reversals` | Compensating postings; spent funds | – (applies OD-04) | Example 4 and C-4 pass | Not started |
| 11 | `statements`: history, statements, audited admin reads | Keyset pagination; running balance by window function | – | Paging is stable while postings arrive | Not started |

### D. Proving it under stress

| # | Feature | Main thing to learn | Decide first | Done when | Status |
|---|---|---|---|---|---|
| 12 | `concurrency-proof`: k6 hot-account runs, crash tests | Isolation levels, measured | **OD-01 (final)** | C-1 to C-4 and D-1 to D-3 pass 50 times in a row; ADR-005 is settled with numbers | Not started |
| 13 | `redis-coordination`: in-flight lock, response cache, key cleanup | Why Redis is never the authority | – | D-4 passes; stopping Redis causes no duplicate | Not started |

### E. Go reconciliation

| # | Feature | Main thing to learn | Decide first | Done when | Status |
|---|---|---|---|---|---|
| 14 | `recon-ingest`: Go service, sqlc, streamed CSV | Schema as a contract between services | OD-09 | G-1 and X-2 pass; the recon role is refused ledger writes | Not started |
| 15 | `recon-matching`: leased worker, matching, summary | SKIP LOCKED, leases, set-based matching | – | Every `match_status` is produced correctly; G-2 passes | Not started |
| 16 | `recon-integration`: drift check, NestJS admin proxy | An independent check that never repairs data | OD-07 | X-1 passes; deliberate drift is detected and reported | Not started |

### F. Production readiness

| # | Feature | Main thing to learn | Decide first | Done when | Status |
|---|---|---|---|---|---|
| 17 | `observability`: logs, metrics, alerts | Signals that reveal a money bug | – | One request id is traceable from NestJS to Go; drift raises an alert | Not started |
| 18 | `release-hardening`: load targets, restore drill, runbooks, API docs | Recovery without rewriting history | – | Load thresholds and G-3 are recorded; a restore passes the invariant checks; the spec matches what was built | Not started |

**Dependencies:** follow the numbers. The only real flexibility is that 11 can move later, and 14-15 need only phase 8 for data, plus reversals from 10 for `REVERSED_INTERNALLY`.

## Where each invariant is proven

Phase 1 tests the database rules directly. The later phases prove the same invariant through the service.

| Invariant | Database rule | Service proof |
|---|---|---|
| INV-01 At least two entries | 1 | 6 |
| INV-02 Debits equal credits | 1 | 6 |
| INV-03 Positive amounts | 1 | 6 |
| INV-04 One currency per posting | 1 | 6 |
| INV-05 No cross-currency transfers | 1 | 9 |
| INV-06 No self-transfers | 1 | 9 |
| INV-07 No negative customer balances | 1 | 8, 9, 12 |
| INV-08 Completed transfers and funding have postings | 1 | 8, 9 |
| INV-09 One original posting, at most one reversal | 1 | 9, 10 |
| INV-10 Entries are never changed or deleted | 1 | 6 |
| INV-11 Reversals are new mirrored entries | 1 | 10 |
| INV-12 One key, at most one effect | 1 | 7, 12, 13 |
| INV-13 An external event is applied once | 1 | 8 |
| INV-14 Projections equal entries | 1 | 6, 16 |
| INV-15 Closed accounts are empty and take no postings | 1 | 5, 10, 12 |
| INV-16 Audit history is append-only | 1 | 2 |

## Corrections to the spec's order

- **Decisions that shape the schema come before phase 1.** OD-03 changes the status enum, OD-04 may add a receivable account, and OD-10 changes a unique index.
- **OD-01 is decided twice.** The spec wants it settled in week 1 but closed with k6 numbers in weeks 7-8. Phase 6 makes isolation a setting with a provisional value; phase 12 decides.
- **Phase 6 has no endpoint.** The commit-time check rejects a posting without its transfer or funding row, so its tests insert that row as a fixture.

## Spec gaps to resolve

| Phase | Gap |
|---|---|
| 1 | `db/01_schema.sql`, called the tested reference, is not in the repo or the document. Rebuild it from the Prisma schema and constraint lists, then re-run the 31 database rejection and accounting checks (Table 46, rows 1-31). If the original file turns up, use it instead. |
| 1 | `CREATE ROLE` is in the migration SQL, but roles belong to the whole cluster. `prisma migrate dev` replays migrations in a shadow database, where it would fail because the roles exist. **Resolved by ADR-011:** roles are provisioned outside migrations, in phase 0. |
| 1 | The spec needs a separate owner role but does not script it. Its CI example migrates as superuser, which would hide missing privileges. **Resolved by ADR-011:** phase 0 provisions `ledgercore_owner`, and migrations run as that role. |
| 0 | The Compose file mounts `/var/lib/postgresql/data`. The `postgres:18.7` image keeps its data in `/var/lib/postgresql/18/docker` and declares its volume at `/var/lib/postgresql`. Mount that path instead. |
| 6 | Compose sets `lock_timeout=3s`, but the retry list has only 40001 and 40P01. A long queue on a hot account can raise 55P03, which has no defined response. |
| 14 | Batches are said to survive a restart, but the uploaded file is stored nowhere. A crash halfway through ingestion cannot resume without another upload. |

## Revisit later

| Phase | Item |
|---|---|
| 5 | Opening an account locks the user row, then reads role and status (ADR-027) |
| 5 | One shared wrapper for admin writes: it calls `requireActiveAdmin` after the locks and records the `DENIED` row after a rollback |
| 5, 8, 9, 10 | Apply ADR-022: admin writes call `requireActiveAdmin` after their locks; moving money checks the customer's status in its transaction |
| 6 | Postings lock each account `FOR NO KEY UPDATE`, then the balances (ADR-029). Test a freeze against at least 3 simultaneous streams |
| 6 | `requireActiveAdmin` refuses to run above `READ COMMITTED`; revisit it with OD-01 |
| 9 | A type for the destination account of a transfer |
| 9 | Show the recipient's name before sending, to catch a mistyped account number (ADR-028) |
| 11 | Admins find an account by its number; until then they need its id |
| 11 | Posting times are transaction start times, so they can differ from commit order |
| 13 | Grant `DELETE` on `idempotency_keys` with the cleanup job |
| 13 | Remove expired refresh tokens, which also needs a `DELETE` grant |
| 14 | Write grants for `ledgercore_recon`, and the specification's check 31 |
| 18 | How long shutdown waits between failing `ready` and closing the server, once the load balancer is known |
| 18 | Provisioning needs a superuser, which many managed PostgreSQL services do not offer |
| 18 | Before real users: email verification, breached-password screening and password reset |

## Before phase 0

- **Git:** the folder is not a repository and has no `origin`. The push hook blocks `main`, so the repository owner makes the first push of `main`.
- **Tools:** start Docker Desktop. `sqlc` (phase 14) and `k6` (phase 12) are not installed.
- **Verify script:** `.claude/scripts/verify.sh` does not run `sqlc diff` or `go test -race`. Propose adding both in phase 14.

## Every phase must also pass

- `.claude/scripts/verify.sh`.
- The shared invariant check: projections equal entries, and debits equal credits per currency.
