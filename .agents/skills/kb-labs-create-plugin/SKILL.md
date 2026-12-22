---
name: kb-labs-create-plugin
description: Create a new KB Labs plugin or scaffold its initial commands and capabilities. Use kb-labs-create-product for services and inspect the existing plugin when adding packages to one.
user-invocable: true
argument-hint: "[plugin-name]"
---

# Create a KB Labs plugin

Identify the plugin's name, purpose, target project and required capabilities from the request. Ask only for information that cannot be inferred. For user-visible behavior, follow the repository's case-first workflow where applicable.

The current CLI scaffold creates a plugin from composable blocks. Preview a plugin named `my-plugin` with:

```bash
kb scaffold run plugin my-plugin --dry-run
```

For plugins that ship a Studio UI remote page, include the `studio` block:

```bash
kb scaffold run plugin my-plugin --blocks base,cli,studio --dry-run
```

The `studio` block generates `rspack.studio.config.mjs` and a canonical `src/studio/pages/OverviewPage.tsx` built on `@kb-labs/sdk/studio` (`UIPage`, `UIPageHeader`, `UIMetricStrip`, `UIKeyValueList`, `UIFilterBar`, `UIStatusBadge`, `UIConfirmModal`, `useAsyncAction`, `useScopedHotkey`, `UIKbd`). Follow [kb-labs-studio-visual](../kb-labs-studio-visual/SKILL.md) and verify plugin UI compliance with `kb-devkit check --only studio-standards`.

Replace `my-plugin` with the requested name. Check `kb scaffold run --help` for the installed version's options and choose the output location and blocks for the user's project. The default scaffold is one package with a V3 TypeScript manifest, not a mandatory three-package workspace. Inspect the generated manifest, package exports and handlers before extending them; consult `cli/scaffold/README.md` when working in the platform repository.

Build using the target workspace's documented build process. Scaffolding writes files but does not register the plugin. For the default project-local output, register it after building:

```bash
kb marketplace plugins add --link .kb/plugins/my-plugin
kb marketplace plugins list
```

Use the actual generated project-relative path if the output differs. Verify the requested commands with their `--help` and appropriate tests. Use the supported SDK and generated handlers as references; do not assume a particular API or cache refresh is required without checking the installed version.
