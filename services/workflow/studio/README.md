# @kb-labs/workflow-studio

Domain-owned federated Visual Workflow Studio UI plugin for KB Labs Studio (ADR-0072).

Provides the Studio pages for Workflow Runs, Catalog, Definition Detail, Background Jobs, Triggers/Schedules, Run Detail, and the Visual Workflow Studio editor.

## Architecture

- Federated via Rspack Module Federation (`rspack.studio.config.mjs`) and loaded by Studio from the workflow service manifest (`./plugin-manifest`).
- Consumes UI primitives and hooks only through `@kb-labs/sdk/studio` and `@kb-labs/sdk/studio-canvas`.
- Shares canonical wire contracts, routes, and constants with sibling `@kb-labs/workflow-*` packages and `@kb-labs/core-contracts`.
- Ships EN/RU locale bundles under `locales/`, copied into `dist/locales/` during build.

## Scripts

```bash
pnpm --filter @kb-labs/workflow-studio build       # tsup ESM/DTS + locales + rspack federation bundle
pnpm --filter @kb-labs/workflow-studio test        # vitest run
pnpm --filter @kb-labs/workflow-studio lint        # eslint src/
pnpm --filter @kb-labs/workflow-studio type-check  # tsc --noEmit
```
