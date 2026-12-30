---
id: S-311
title: Marketplace-installed plugin tarball executes in a local project runtime
persona: solo-developer
area: marketplace
priority: P1
status: active
release: false
modes: [local]
surfaces: [api]
---

## Goal

As a developer, I can run a plugin command from the package archive pinned to my registered local project, with the package's production dependencies available to the project runtime.

## Prerequisites

- [ ] A local KB Labs host has a registered project.
- [ ] The project Marketplace lock pins `@kb-labs/commit` to an installed package archive.
- [ ] The installed package's production dependencies were resolved into the extension store.

## Steps

| # | Action | Expected |
|---|---|---|
| S-311.1 | In local mode, request `commit plan delete --json` through the registered project's host command execution route | The host-owned project runtime loads the pinned Marketplace package and its production dependencies, resolves `commit plan delete` from its own command registry, and returns an `execution:done` event with exit code 0. |
| S-311.2 | Install a Registry package tarball declaring third-party production dependencies (`dep-mid` -> transitive `dep-leaf`, plus a package with a `postinstall` script) alongside a root-satisfied dependency via `RegistryPackageSource.install()` | Missing production dependencies are materialized into `<packageRoot>/node_modules` using `pnpm` with `--ignore-scripts` and `node-linker=hoisted` against the configured `dependencyRegistryUrl` without creating or mutating `<root>/package.json` or duplicating already-satisfied root packages; `postinstall` never executes; importing the installed package resolves both transitive and root dependencies cleanly. `withShareToken()` preserves `dependencyRegistryUrl`. |
| S-311.3 | Install a Registry package tarball whose dependency returns HTTP 404 or declares a disallowed protocol (`file:`, `link:`, `git+https:`, `https:`, or `workspace:` missing from root) | `RegistryPackageSource.install()` fails closed with `RegistryPackageError` (`code: 'DEPENDENCY_RESOLUTION_FAILED'`), rejects disallowed protocols before invoking `pnpm`, and atomically rolls back `<root>/node_modules/<pkg>` (leaving no directory on fresh install and restoring the prior version on upgrade). |
