# @kb-labs/preview

Preview tunnel plugin for exposing loopback development services on isolated preview domains (`S-424`, `ADR-0064`).

## Surfaces

- **CLI / REST / MCP:** Create, list, inspect, and revoke isolated preview tunnels targeting a running development port on an assigned execution node.
- **Studio:** View active preview tunnels, expiration status, and copyable preview URLs without leaking Studio cookies or session credentials.

## Security Invariants

- Preview domains must be strictly isolated from the Studio registrable domain (collisions and multi-label public-suffix overlaps fail closed with `KB_HOST_EXPOSURE_REFUSED`).
- Preview tokens are returned once on creation and persisted solely as SHA-256 hashes.
- Studio cookies (`kb_access`, `kb_refresh`, `kb_csrf`, `__Host-*`) are stripped before upstream dispatch and from upstream `Set-Cookie` headers.
- Projects locked to `local-only` execution residency refuse cloud preview tunnel creation and revoke existing tunnels on policy transition.
