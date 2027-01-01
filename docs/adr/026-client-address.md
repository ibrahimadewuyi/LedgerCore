# ADR-026: The caller's IP address

**Status:** Accepted, 31 December 2026.

## Context

Behind a load balancer, every TCP connection comes from the load balancer. It appends the real address to `X-Forwarded-For`, but callers can send that header too.

## Decision

- `TRUSTED_PROXIES` lists the addresses of our proxies, or is `none`. It is required.
- The header is used only if the connection comes from a listed proxy. It is read from the right, skipping listed proxies.
- IPv6 callers are counted by /64 network. Audit rows and refresh tokens store the full address.

## Alternatives

- **The first address in the header.** The caller writes it.
- **Trust a fixed number of proxies.** Anyone who reaches the API directly is believed too.
- **Assume `none` when the setting is missing.** All callers would silently share one address in production.

## Consequences

- A change of proxy addresses needs a change of the setting.
- `none` behind a proxy is wrong, and the API cannot notice it.
