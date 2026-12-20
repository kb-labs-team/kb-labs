---
name: kb-labs-update
description: Inspect or update an installed KB Labs platform using kb-create. Use marketplace workflows for plugin updates and the package manager for ordinary dependency changes.
user-invocable: true
---

# Update the KB Labs platform

Establish whether the user wants only an availability check or has asked to apply an update. Inspect the installed launcher and platform with:

```bash
kb-create status
kb-create update --help
```

Use the launcher's documented read-only planning or version information when available to answer a check-only request. Do not run `kb-create update` merely to inspect a diff: the current implementation can stage and activate an update, and a confirmation prompt is not guaranteed. If the user requested an update, use the installed launcher's supported options and preserve their requested version or channel. Do not infer permission for deployment, publication, or unrelated changes.

After applying, check `kb-create status` and `kb-create doctor`; investigate any failure with `kb-labs-troubleshoot`. Preserve diagnostics and user data. Do not assume that reinstalling is a safe downgrade or that an update refreshes agent skills. In a development checkout, follow its service configuration and `kb-dev` rules if service verification is needed.

## Distribution, auth, and recovery defaults

- **Distribution split (2026-12-20):** platform and adapters update from `https://registry.npmjs.org` (override explicitly with `--marketplace-npm-url` or `--registry`), while plugins update through the KB Labs Marketplace Registry (`kind: "registry"`, no silent fallback to npm).
- **Declarative config and smart defaults:** `kb-create update` accepts declarative JSON/YAML `--config <path>` and resolves `--platform-root` automatically (`--platform-root` → `KB_PLATFORM_ROOT` → sole `gateway-roots.json` root → `~/kb-platform`).
- **4-plane auth separation:** registry tokens live in `~/.kb/tokens.json` (`0600`, managed via `kb hub auth login|status|logout` and `kb auth tokens --gateway-url <url>`, overridable by `KB_REGISTRY_TOKEN`), isolated from origin-keyed platform credentials (`~/.kb/credentials.json`) and sessions (`~/.kb/session.json`).
- **Recovery & execution backend:** if an update breaks admin access, use `kb-create doctor --recover` locally or offline `kb-gateway-recover` (from `@kb-labs/gateway-app`) on Docker Compose / VPS. The `subprocess` execution backend is retired; one-shot CLI uses `workerPool`.
