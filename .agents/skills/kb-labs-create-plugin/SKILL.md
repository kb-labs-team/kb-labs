---
name: kb-labs-create-plugin
description: Create a new KB Labs plugin or scaffold its initial commands and capabilities. Use kb-labs-create-product for services and inspect the existing plugin when adding packages to one.
user-invocable: true
argument-hint: "[plugin-name]"
---

# Create a KB Labs plugin

Identify the plugin's name, purpose, target project and required capabilities from the request. Ask only for information that cannot be inferred. For user-visible behavior, follow the repository's case-first workflow where applicable.

## Installed project

1. From the project root, choose the blocks the user needs. For a Studio page use `kb scaffold run plugin <slug> --blocks studio --mode standalone --yes`. The default output is `.kb/plugins/<slug>`. For other targets or CLI versions check `kb scaffold run --help`. Inspect existing files before modifying an existing plugin.
2. Implement the requested behavior and tests in the generated package. Studio uses `src/studio/pages/OverviewPage.tsx` and `@kb-labs/sdk/studio`. Keep generated manifest, build settings and exports unless the feature needs changes. JSON imports, Vitest, jsdom and @testing-library/react are included. When available, use `fs_write` with `additionalFiles` for related source and test files in one review.
3. In the plugin directory run `npm install && npm run verify` (use `pnpm install` for pnpm). Check exit status, tests, types and builds. Report any missing checks or failures.
4. Ask before connecting a verified plugin. Studio offers **Connect plugin**. From the project root the CLI alternative is `kb marketplace link .kb/plugins/<slug> --scope project`. Do not edit the registry manually. Confirm that the requested page or command actually works before claiming activation.

## KB Labs platform repository

Follow project cases and build instructions. Preview with `kb scaffold run plugin <slug> --blocks base,cli,studio --dry-run` and select blocks and output for the workspace. Refer to `cli/scaffold/README.md`, the generated V3 manifest and SDK handlers. For Studio follow kb-labs-studio-visual and run `kb-devkit check --only studio-standards`.
