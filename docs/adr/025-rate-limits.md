# ADR-025: Rate limits (OD-12)

**Status:** Accepted, 31 December 2026.

## Context

The specification proposes 5 logins a minute "per account and IP", which can be read in two ways. A strict limit on the email alone lets anyone lock a user out. A limit on the pair alone lets many addresses guess one password, and one address try many emails.

## Decision

- Login, per minute: 5 for the pair of IP address and email, 30 for the email, 60 for the IP address. They are checked in the order IP address, pair, email, and stop at the first refusal.
- Registration: 10 a minute per IP address. The specification has no limit for it.
- Refresh, and other requests that are not `GET`: 30 a minute per user. `GET`: 300.
- Counters live in Redis. If it is down or does not answer in 100 ms, reads are allowed and everything else is counted in memory.

## Alternatives

- **Allow everything without Redis.** An outage would remove the protection of passwords.
- **Refuse logins without Redis.** Redis would become something the API cannot work without.

## Consequences

- Locking a user out takes at least 6 IP addresses, and ends about a minute after the attack.
- Up to 30 guesses a minute on one account are possible, about 43,000 a day. Breached-password screening is required before real users.
- Without Redis, each copy of the API counts alone.
- The numbers are not measured. They are constants in one place.
