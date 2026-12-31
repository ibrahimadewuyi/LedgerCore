# ADR-023: What login and registration reveal

**Status:** Accepted, 30 December 2026.

## Context

A list of people who have an account helps an attacker. A login that skips the slow password check for an unknown email reveals this by its speed. Registration must say something when an email is taken, and the project does not send email yet.

## Decision

- An unknown email, a wrong password and a disabled user get the same `401`. Each runs one Argon2id check with the same settings, against a dummy hash if the email is unknown.
- The email typed in a failed login for an unknown account is not stored, because it may be a password.
- Registering a taken email gives `409`.

## Alternatives

- **A vaguer message with the `409`.** The status alone still reveals it.
- **Always answer "check your inbox".** This closes the gap, but needs email.

## Consequences

- Registration reveals who has an account until email verification exists. That is required before real users.
- Phase 4's rate limits slow down bulk checking.
