# ADR-025: Rate limits (OD-12)

**Status:** Accepted, 31 December 2026.

## Context

The specification proposes 5 logins a minute "per account and IP", which can be read in two ways. A strict limit on the email alone lets anyone lock a user out. A limit on the pair alone lets many addresses guess one password, and one address try many emails.

## Decision

- Login, per minute: 5 for the pair of IP address and email, 30 for the email, 60 for the IP address. They are checked in the order IP address, pair, email, and stop at the first refusal.
- Registration: 10 a minute per IP address. The specification has no limit for it.
- Refresh, and other requests that are not `GET`: 30 a minute per user. `GET`: 300.
- Reads are counted in Redis only, and allowed if it is down or does not answer in 100 ms.
- Everything else is counted in the API's memory first, then in Redis. The higher count decides. If Redis is down or late, memory decides alone.
- Memory holds at most 100,000 counters. When it is full, Redis decides alone for new subjects; without Redis they are refused.

## Alternatives

- **Allow everything without Redis.** An outage would remove the protection of passwords.
- **Refuse logins without Redis.** Redis would become something the API cannot work without.
- **Count in memory only when Redis fails.** Built first, and rejected after verification: 50 simultaneous logins sometimes let 7 or 8 reach the password check instead of 5. A timeout does not mean that Redis did not count, and the memory counter started from zero, so each of the two counters could allow the full limit.
- **Use memory only after a timeout, but always count in it.** This fixes late answers, but a Redis that comes back empty would allow the full limit again.

## Consequences

- Locking a user out takes at least 6 IP addresses, and ends about a minute after the attack.
- Up to 30 guesses a minute on one account are possible, about 43,000 a day. Breached-password screening is required before real users.
- One copy of the API keeps to the limits even when Redis is late, down or comes back empty, unless its memory is full or it restarts. Without Redis, each copy counts alone, so 3 copies can allow three times as much.
- Every counted attempt also uses memory in the API while Redis works.
- The numbers are not measured. They are constants in one place.
