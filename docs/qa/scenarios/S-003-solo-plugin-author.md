---
id: S-003
title: S-003 — Scaffold and link a plugin author’s local loop
persona: plugin-author
area: plugins
priority: P1
status: active
release: true
modes: [local, secured]
surfaces: [cli]
---

## Goal

A plugin author scaffolds a plugin, builds it, links it into a project with the V2 marketplace, invokes a command, and sees an edit after rebuilding.

## Prerequisites

- [ ] V2 platform and initialized project; pnpm and workspace dependencies available.
- [ ] In secured mode, sign in to the installed CLI as an administrator before linking the generated plugin.

## Steps

| # | Action | Expected |
|---|---|---|
| S-003.1 | On an installed platform, run `kb scaffold run plugin demo --mode standalone --yes` | Scaffold creates exactly one package under `.kb/plugins/demo` in standalone mode, named `@kb-labs/demo`, and that package can import `@kb-labs/sdk`; the installed platform contains the SDK's runtime peer packages as shared platform artifacts, including `@kb-labs/shared-tool-kit`. |
| S-003.2 | Run the generated tests, type-check the optional Studio block and build the plugin | The greeting test imports the generated source. CSS module imports type-check. The root plugin package builds successfully, emits its manifest, and each declared CLI handler resolves relative to that manifest. For example, `./cli/commands/hello.js#default` resolves to `dist/cli/commands/hello.js`. |
| S-003.3 | Run `kb marketplace link .kb/plugins/demo` | `kb marketplace list --json` shows the linked plugin as a local project plugin; `.kb/marketplace.lock` records the same plugin ID and its relative path. |
| S-003.4 | Run `kb --help` and `kb demo hello` | The `demo` command group is listed and the command prints `Hello, World from demo!`. |
| S-003.5 | Change the greeting in the generated plugin source under `src/core`, rebuild with `pnpm build`, and run `kb demo hello` again | The command prints the edited greeting, showing the author loop works without publishing. |
| S-003.6 | Run `kb marketplace unlink <plugin ID returned by kb marketplace list --json>` | That plugin ID is removed from the project plugin list and `.kb/marketplace.lock`. |
| S-003.7 | From the registered plugin workspace, run `kb docs generate-cli-reference --output docs/CLI-REFERENCE.md` | The command writes the generated CLI reference into that project. Running it outside a registered project fails before writing, because its default and requested output paths are project files. |
| S-003.8 | Run `kb marketplace link /path/to/plugin` | CLI rejects the absolute path with a clear validation message that `--link` must be relative to the selected scope directory; it does not call the marketplace. |
| S-003.9 | Scaffold a plugin and run its documented build command | The generated plugin builds successfully; TypeScript does not report TS6053 while resolving its build config. |
| S-003.10 | Inside a registered project, create a local plugin directory (e.g. `./my-local-plugin` with `package.json`, built `dist/manifest.json` / `dist/manifest.js`, and CLI command handler) and connect it via `kb marketplace link ./my-local-plugin` without manually editing `.kb/marketplace.lock` | `kb marketplace list --json` lists the plugin as a local project plugin, `.kb/marketplace.lock` records the plugin ID and relative path cleanly through the CLI, and the plugin command executes. |
| S-003.11 | Add a new CLI command (or update manifest exports and package metadata) in that local plugin, rebuild it, and run `kb marketplace sync --scope project` without manually editing `.kb/marketplace.lock` | `.kb/marketplace.lock` keeps the clean local link entry (`{ link, enabled, source: "local" }` in schema v3) without manual edits, `.kb/marketplace.manifests.json` reflects the updated plugin manifest and integrity, `kb --help` lists the new command and it executes, and re-running `kb marketplace sync --scope project` is idempotent. |
| S-003.12 | In a newly scaffolded standalone plugin with no ancestor dependencies, install from the public registry with pnpm and repeat with plain npm install in a separate clean folder, then run `npm run verify` with and without the Studio block. | One command type-checks, runs the test suite with one worker, and builds the plugin. npm can resolve the DevKit peer version of Vitest without force or legacy peer flags. The public DevKit preset emits dist/manifest.json. A standalone Studio plugin supports JSON imports and React interaction tests with jsdom after the normal install. CLI-only plugins omit these browser dependencies. Studio builds also emit the configured remote. Verification fails when the manifest is missing, invalid or belongs to a different package or when the Studio remote is missing or empty, even if the build process returned zero. The generated README and CLI direct authors and agents to this command. On an npm-only machine the standalone CLI and README show npm install before npm run verify. Standalone next steps use the generated folder itself and do not assume a packages subdirectory or a workspace root. With or without Studio, the generated package declares the SDK as a peer and a development dependency, with no platform packages in runtime dependencies, so the built plugin can be installed from the marketplace. |
| S-003.13 | Call the MCP `kb-labs__scaffold_preview` tool with plugin name `approvals` and blocks `base,cli,studio` | The response includes the equivalent scaffold command with `--dry-run`, output directory, generated file paths, CLI command and Studio page route, rendered remote configuration and manifest wiring from the same renderer as CLI dry-run. No files are written. |
| S-003.14 | Call the MCP `kb-labs__scaffold_preview` with scope `plugin` and block `studio-page`, then with valid npm scope and generator block IDs in each layout mode. | The tool advertises supported values and reports invalid fields with actionable choices or scope guidance. Valid requests render normally without writing files. Inputs are never rewritten. If templates are unavailable, other MCP tools remain listed. |
