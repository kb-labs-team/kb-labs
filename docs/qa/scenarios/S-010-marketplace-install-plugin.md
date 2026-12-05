---
id: S-010
title: Marketplace — Install plugin
persona: solo-developer
area: marketplace
priority: P0
status: active
release: true
modes: [local, secured]
surfaces: [cli]
---

## Goal
Developer discovers a plugin in the marketplace and installs it. Plugin commands appear in CLI after install.

## Prerequisites
- [ ] Platform installed, `kb-dev start` done
- [ ] Internet access (marketplace registry)
- [ ] In secured mode, the CLI has a saved user session created by `kb auth login`.

---

## Steps

| # | Action | Expected |
|---|---|---|
| S-010.1 | From the project root, run `kb marketplace install @kb-labs/commit@<version> --json`, then run `kb marketplace install @kb-labs/commit@<version> --scope platform --json` | Both commands exit 0 and print JSON results whose `installed` list contains the canonical manifest ID `@kb-labs/commit` at the selected exact version. Each scope's schema v3 lock records the canonical ID, npm package name, exact version, and integrity, so the package can be resolved from a portable lock identity. The platform receipt and every installed package version under the platform's `node_modules` are identical before and after both installs. |
| S-010.2 | Run `kb marketplace plugins list` | The plugin is listed by its canonical manifest ID `@kb-labs/commit`, with its version and enabled state. |
| S-010.3 | Inspect `.kb/marketplace.lock` after installing `@kb-labs/commit` | The schema v3 plugin entry is keyed by the canonical `kb.plugin/3` manifest ID (`@kb-labs/commit`) and records the npm package name as `package: "@kb-labs/commit"`, alongside the exact version, integrity, source kind, and enabled state; its key equals the installed manifest's `id`, so the lock identity does not depend on a machine-local store path. |
| S-010.4 | Run `kb commit plan show --json` from a project with the Marketplace-installed Commit plugin | Command is discoverable, loads the handler's platform APIs from the installed platform, exits 0, and returns its documented empty-plan result; loading does not fail because a store entry has a missing or nested platform package. |
| S-010.5 | Run `kb marketplace install @kb-labs/commit@<version>` again | Installation remains pinned to the requested exact version without a duplicate lock entry. |
| S-010.6 | In secured mode, remove the saved CLI session and run `kb marketplace plugins list --scope platform --json` | The command exits non-zero with JSON error code `KB_AUTH_REQUIRED`, message `Authentication is required.`, and the catalogued login hint rendered with the configured Gateway URL; it does not report an internal error. |
| S-010.7 | From the project root, run `kb marketplace plugins doctor --scope project --json` against the running installed platform; repeat after stopping the host | With the host running, the CLI receives its gateway address from the installed platform and returns `{ "ok": true, "data": ... }`. With the host stopped, it exits non-zero with `KB_HOST_UNREACHABLE`, the catalogued `kb-create start` / `kb-create doctor` hint, and no `INTERNAL_ERROR`. |
| S-010.8 | From the project root, run `kb marketplace install <fixture-plugin>@<version> --scope project --json` where the plugin has a transitive dependency published only by the configured npm source | The command exits 0, the JSON `installed` list contains the fixture plugin, its transitive dependency is resolved from the configured source, and the installed plugin is discoverable in project scope. |
| S-010.9 | Run `kb marketplace plugins search <fixture-query> --json` for a known public Marketplace Registry plugin, then run `kb marketplace plugins list --scope project --json` after installing the result | Search returns `{ entries, total }` with the matching canonical plugin ID, version, and install identity from the KB Labs Marketplace Registry; npm package registries are not queried for discovery. The installed list returns the selected project's installed plugins, including canonical ID, pinned version, source, enabled state, and scope. Both commands work in local and secured modes with their normal Gateway authentication. |

## CLI discovery and installed-list contract

The default catalog is the KB Labs cloud Marketplace Registry. The platform may
be configured with another Registry; a failing configured Registry is reported
as an error and is not silently replaced by the cloud catalog. Search does not
query npm package registries such as Verdaccio.

```bash
kb marketplace plugins search commit
kb marketplace plugins search commit --json
kb marketplace plugins list --scope project --json
kb marketplace plugins list --scope platform --json
kb marketplace plugins list --scope all --json
```

`search` requires a non-empty query. Human output shows the number of matches,
then each package ID, available version, and description when present. In JSON,
the successful envelope contains `data.entries` and `data.total`; each entry
contains `id`, `version`, `primaryKind`, and `provides`, and may contain
`description` or `permissions`. A catalog entry without a canonical installation
identity has `installable: false`; it must not be presented as installable.
A successful search with no matches returns an empty `entries` array and `total`
zero, rather than a service error.

`list` shows installed plugins, not uninstalled catalog results. Its human
output shows the total and enabled/disabled counts, then each ID, pinned version,
source, enabled state, and, for `--scope all`, its scope. JSON contains
`data.entries` and `data.total`; each entry includes `id`, `version`, `source`,
`scope`, `enabled`, `primaryKind`, and `provides`. A Registry installation may
also expose its verification status. Without `--scope`, a registered project's
current directory selects project scope; otherwise the command uses platform
scope. `all` queries both scopes, with the project entry winning if an ID exists
in both.

Invalid or missing inputs return a non-zero JSON error with code
`KB_RUNTIME_INPUT_INVALID` and an actionable hint. An unavailable Marketplace
returns a non-zero `KB_SERVICE_UNAVAILABLE` error; a stopped host reports
`KB_HOST_UNREACHABLE`. In secured mode an absent session reports
`KB_AUTH_REQUIRED`, and an authenticated caller without the necessary permission
receives `KB_AUTH_FORBIDDEN`. Errors must not be reported as an empty result.
Local mode uses the platform's local authentication gate. Hosted team deployment
and a self-hosted Marketplace remain separately planned under S-266 and S-328.

For example, searching a catalog that contains one plugin returns a successful
JSON envelope with the plugin's available version:

```json
{"ok":true,"data":{"entries":[{"id":"@kb-labs/commit","version":"2.120.1","primaryKind":"plugin","provides":["plugin"],"description":"Commit workflow"}],"total":1}}
```

A successful empty search has `{"ok":true,"data":{"entries":[],"total":0}}`.
The user can then refine the query; an empty search result does not mean the
Registry is unavailable. If Registry lookup fails, the error message identifies
the unavailable service and its hint tells the user to check the configured
Registry and retry. The CLI must never invent permission or signature information:
if catalog metadata is absent, that information is unavailable until it can be
verified from a trusted source. After installation, the list may show the actual
`signatureStatus` recorded for the package, including `verified` or `unsigned`.
