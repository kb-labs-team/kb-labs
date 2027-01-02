---
id: S-346
title: Adapters — scaffold, build, and bind a local adapter
persona: plugin-author
area: platform-core
priority: P1
status: active
release: true
modes: [local]
surfaces: [cli]
---

## Goal

A local platform developer can create an adapter from the built-in scaffold,
build it, connect it to the platform, and verify that the platform resolves it
for the adapter capability it implements.

## Prerequisites

- [ ] A running local platform with the built-in scaffold command and Marketplace available.
- [ ] An initialized platform workspace and package-manager access for installing the generated adapter's dependencies.
- [ ] `@kb-labs/commit` is installed and enabled in the project; a harmless fixture change is staged in its Git repository.

## Steps

| # | Action | Expected |
|---|---|---|
| S-346.1 | From the platform root, run `kb scaffold run adapter demo-adapter --scope @acme --mode standalone --yes` | The scaffold creates the standalone adapter under `adapters/demo-adapter`, with package identity `@acme/demo-adapter` and a manifest that declares the `ILLM` capability. |
| S-346.2 | From `adapters/demo-adapter`, run `pnpm install` and `pnpm build` before editing the generated implementation | The generated adapter builds successfully against the public SDK contract and emits its entry point and manifest without requiring changes to the scaffold output. |
| S-346.3 | Edit `src/llm.ts` so `complete` returns a deterministic response whose content contains a valid Commit plan for the staged fixture change and a recognizable subject such as `test(adapter): verify local adapter execution` | The adapter implementation returns an `ILLM` response through the SDK contract, including the response content and usage fields. |
| S-346.4 | From `adapters/demo-adapter`, run `pnpm build`; then from the platform root run `kb marketplace link --scope platform --link adapters/demo-adapter`, `kb marketplace trust grant @acme/demo-adapter --scope platform --dev-path --json`, `kb marketplace bind llm @acme/demo-adapter`, and `kb-create restart --platform-root <platform-root>` | The package build succeeds and emits the adapter entry point and manifest. Marketplace lists the local package at platform scope, explicit `--dev-path` trust approval succeeds (`ok: true`, aligning with S-433.4 fail-closed trust), platform config binds the `llm` slot to `@acme/demo-adapter`, and `kb marketplace slots --json` reports the restarted host resolved that binding as `mode: "real"`. |
| S-346.5 | From the project root, run `kb commit commit --dry-run --json` | The JSON result reports `plan.metadata.llmUsed: true`, contains the recognizable subject returned by the generated adapter, and reports `applied: false`. No commit is created, and the index and working tree are unchanged. This proves an installed plugin called the generated adapter through the public platform binding. |
| S-346.6 | Run `kb marketplace slots --json` | The `llm` slot reports `@acme/demo-adapter` as its resolved implementation with `mode: "real"`; other adapter slots remain available. |

## Dependencies

- [S-003](S-003-solo-plugin-author.md) covers the corresponding local author loop for plugins.
- [S-048](S-048-project-adapter-binding.md) covers platform adapter configuration and project isolation.
