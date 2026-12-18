---
id: S-345
title: Workspace developer stand runs Studio and a project workflow
persona: developer
area: developer-experience
priority: P1
status: planned
release: false
modes: [local]
surfaces: [cli, studio]
---

## User value

As a workspace contributor, I can start the platform from a clean checkout with one documented command, use Studio with no registered projects, register an isolated fixture project, and run its workflow against the same local platform services used by the workspace.

## Prerequisites

- [ ] A clean workspace checkout with dependencies installed and workspace build complete.
- [ ] The developer stand config is available at `.kb/devservices.stand.yaml`; its first start provisions local-only defaults and secrets without requiring a hand-edited config or copied secret.
- [ ] The retired multiprocess configs are absent; optional release staging remains available through `.kb/devservices.verdaccio.yaml`.
- [ ] The stand uses workspace-built services and Studio, isolated state, and an isolated port namespace; it does not read or write a user's normal platform data.
- [ ] An isolated fixture project contains one deterministic workflow that can complete without external credentials.

## Steps

| # | Action | Expected |
|---|---|---|
| S-345.1 | From the clean workspace root, run `scripts/dev-stand.sh setup`. | Setup installs frozen dependencies, builds the Go tools and workspace in the repository order, then starts the stand. First-run preparation provisions local-only defaults and secrets. Startup reports required services ready and prints the Studio/Gateway URLs; no manual secret creation or config editing is required. |
| S-345.2 | Open the reported Studio URL before registering a project. | With the empty registry, local mode skips human login and shows the full-screen `Set up your first project` onboarding with `Create new` and `Connect existing`; the main Studio shell and Dashboard remain unavailable. In secured mode the user authenticates first, then sees the same onboarding. |
| S-345.3 | In onboarding choose `Connect existing`, select and register the isolated fixture project directory, then open its workflow page. | The fixture appears as the selected project and the main Studio shell opens. Registration does not modify files in the fixture. The workspace checkout is not implicitly registered. |
| S-345.4 | On the first visit to the selected fixture's Workflows page, run the deterministic workflow once and inspect its run. | The initial run request succeeds without a retry or page reload. The workflow completes with status `SUCCESS`; its run detail identifies `journey-hello` and the selected fixture project. |
| S-345.5 | Run `scripts/dev-stand.sh stop`, then `scripts/dev-stand.sh start` (optionally with `--net-offset N` on both commands). | The stand starts without reinstalling or rebuilding. Studio and required services become ready again. The fixture project remains registered and its completed run remains visible; no port-0 or stale-runtime endpoint is shown during startup. |
| S-345.6 | From the workspace checkout, run `./kb --help` and `./kb project list --json`. | Both commands execute the CLI built in this checkout, use the development stand's registry and platform root, and discover the running stand's configured network offset; output does not come from or depend on the globally installed `kb`. |
| S-345.7 | Change to the registered fixture project's directory and run `<workspace>/kb project show . --json`. | The CLI resolves the caller's current directory as that fixture in the development stand registry and returns its registered project record. The launcher preserves the caller's working directory and does not consult or modify the developer's global registry. |
| S-345.8 | Install the frozen workspace dependencies in a clean checkout and start the stand with its checked-in configuration. | Every configured platform adapter resolves from the workspace root, including the configured LLM provider, and Host starts without manually linking packages or editing configuration. Starting the stand does not require provider credentials. |
