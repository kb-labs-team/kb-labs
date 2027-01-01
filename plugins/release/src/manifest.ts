/**
 * KB Labs Release Manager - Manifest V3
 *
 * Migration from V2 to V3 following best practices from V3-MIGRATION-GUIDE.md
 *
 * Key changes:
 * - Schema: kb.plugin/3
 * - Commands use handler#default suffix
 * - Commands have handlerPath field
 * - Permissions moved to manifest level
 * - All imports from @kb-labs/sdk
 */

import {
  defineCommandFlags,
  combinePermissions,
  gitWorkflowPreset,
  kbPlatformPreset,
  npmPublishPreset,
  ciEnvironmentPreset,
} from '@kb-labs/sdk';
import {
  RELEASE_BASE_PATH,
  RELEASE_ROUTES,
  RELEASE_CACHE_PREFIX,
  RELEASE_COLLECTIONS,
  RELIABILITY_COLLECTIONS,
} from './contracts/index.js';
import { CHECKS_CONCURRENCY } from './core/index.js';

/**
 * Build permissions using presets:
 * - gitWorkflow: HOME, USER, GIT_*, SSH_* for git/changelog operations
 * - kbPlatform: KB_* env vars and .kb/ directory
 * - npmPublish: NPM_TOKEN, npm registry access for publishing
 * - ciEnvironment: CI, GITHUB_TOKEN for CI/CD integrations
 * - Custom: KB_RELEASE_*, additional fs paths
 */
const pluginPermissions = combinePermissions()
  .with(gitWorkflowPreset)
  .with(kbPlatformPreset)
  .with(npmPublishPreset)
  .with(ciEnvironmentPreset)
  .withEnv([
    'KB_RELEASE_*',
    'KB_REGISTRY_URL',
    'KB_REGISTRY_TOKEN',
    'KB_REGISTRY_SIGNING_KEY',
    'KB_REGISTRY_AUTHOR_HANDLE',
    'NODE_ENV',
  ])
  .withFs({
    mode: 'readWrite',
    allow: [
      '.kb/release/**',
      'package.json',
      '**/package.json',
      'pnpm-workspace.yaml',
      '**/*.yml',
      '**/*.yaml',
      'CHANGELOG.md',
      '**/CHANGELOG.md',
    ],
    // Note: deny patterns (*.key, *.secret, node_modules) are enforced by platform
  })
  .withShell({
    allow: ['bash', 'git', 'gh', 'npm', 'npx', 'pnpm'], // release gates/builds plus git, gh workflow dispatch/sync, npm publishing, and configurable pnpm scripts
    // Must match CHECKS_CONCURRENCY (core/checks.ts): the process
    // broker grants at most this many concurrent shells per plugin, so a lower
    // value here throttles perPackage check batches to 1-at-a-time and can
    // blow their timeout; a higher value defeats the plugin's own batching.
    maxConcurrent: CHECKS_CONCURRENCY,
  })
  .withNetwork({
    fetch: ['*'], // npm registry metadata sync for published versions
  })
  .withPlatform({
    cache: [RELEASE_CACHE_PREFIX], // Cache namespace prefix for plan/changelog caching
    llm: true,                       // LLM for changelog generation
    analytics: true,                 // Track release events
    activity: { publish: true },     // Best-effort high-level release domain Activity events
    events: {
      publish: ['release.promoted', 'release.rolled_back', 'release.published'],
    },
    database: {
      document: {
        collections: [
          RELEASE_COLLECTIONS.publishedVersions,
          RELEASE_COLLECTIONS.channelPointers,
          RELEASE_COLLECTIONS.ciRuns,
          RELIABILITY_COLLECTIONS.executions,
          RELIABILITY_COLLECTIONS.attempts,
          RELIABILITY_COLLECTIONS.events,
        ],
      },
    },
  })
  .withQuotas({
    // 30 min default for complex releases (167 packages); overridable via
    // KB_RELEASE_CHECKS_TIMEOUT_MS for profiling/tuning without a rebuild.
    timeoutMs: Number(process.env.KB_RELEASE_CHECKS_TIMEOUT_MS) || 1800000,
    memoryMb: 6144, // flow builds can include memory-intensive Rspack and Next.js packages on 7 GB hosted runners
    cpuMs: 300000, // 5 min CPU time
  })
  .build();

export const manifest = {
  schema: 'kb.plugin/3',
  id: '@kb-labs/release',
  version: '0.1.0',

  display: {
    name: 'Release Manager',
    description: 'Plan, execute, and audit releases across your workspace',
    tags: ['release', 'publish', 'versioning'],
  },
  i18n: {
    locales: ['en', 'ru'],
  },

  // Platform requirements
  platform: {
    requires: ['storage', 'cache'], // cache required for plan/changelog caching
    optional: ['llm', 'analytics', 'activity', 'logger', 'documentDatabase'],
  },

  // Setup handler - V3 pattern
  setup: {
    handler: './setup/handler.js#default',
    describe: 'Prepare the .kb/release workspace (plans, reports, backups).',
  },

  // CLI commands - V3 format
  cli: {
    groupMeta: [
      { path: 'release', describe: 'Release management commands' },
      { path: 'release train', describe: 'Unified 4-track release train commands' },
      { path: 'release versions', describe: 'Published versions registry, sync, smoke & promotion commands' },
      { path: 'release runs', describe: 'Tracked GitHub Actions release workflow runs' },
    ],
    commands: [
      // release:plan - Analyze changes and prepare release plan
      {
        path: 'release plan',
        category: 'Pipeline',
        describe: 'Analyze changes and prepare release plan',
        operationType: 'analyze' as const,
        longDescription: 'Detect modified packages and compute version bumps based on changes',

        handler: './cli/commands/plan.js#default',

        flags: defineCommandFlags({
          scope: { type: 'string', description: 'Package scope (glob pattern)' },
          flow: { type: 'string', description: 'Named release flow from release.flows' },
          bump: {
            type: 'string',
            choices: ['patch', 'minor', 'major', 'auto'] as const,
            default: 'auto',
            description: 'Version bump strategy',
          },
          channel: {
            type: 'string',
            choices: ['stable', 'canary'] as const,
            default: 'stable',
            description: 'Release channel — canary previews the -canary.<shortsha> version shape',
          },
          json: { type: 'boolean', description: 'Print plan as JSON' },
        }),

        examples: [
          'kb release plan',
          'kb release plan --scope packages/*',
          'kb release plan --bump minor',
          'kb release plan --channel canary',
          'kb release plan --json',
        ],
      },

      // release:run - Execute release process
      {
        path: 'release run',
        category: 'Pipeline',
        describe: 'Execute release process (plan, check, publish)',
        operationType: 'execute' as const,
        longDescription: 'Run full release: plan versions, run checks, publish packages',

        handler: './cli/commands/run.js#default',

        flags: defineCommandFlags({
          scope: { type: 'string', description: 'Package scope or glob pattern (e.g. @my-org/core, packages/*)' },
          bump: {
            type: 'string',
            choices: ['patch', 'minor', 'major', 'auto'] as const,
            default: 'auto',
            description: 'Version bump override (default: auto-detect from commits)',
          },
          strict: { type: 'boolean', description: 'Fail on any check failure' },
          channel: {
            type: 'string',
            choices: ['stable', 'canary'] as const,
            default: 'stable',
            description: 'Release channel — canary publishes straight to npm under a prerelease tag, no git commit/tag',
          },
          'dry-run': { type: 'boolean', description: 'Simulate release without publishing or tagging' },
          'skip-checks': { type: 'boolean', description: 'Skip pre-release checks' },
          'skip-build': { type: 'boolean', description: 'Skip build step' },
          'skip-verify': { type: 'boolean', description: 'Skip artifact verification (npm pack check)' },
          'skip-publish': {
            type: 'boolean',
            description: 'Prepare-only: build, version, changelog, git commit/tag — never publish to npm. No npm credentials required. Pair with a tag-triggered CI job running `kb release stable publish`.',
          },
          'no-verify': { type: 'boolean', description: 'Pass --no-verify to git push (bypasses pre-push hooks)' },
          yes: { type: 'boolean', description: 'Skip confirmation prompt — for CI/headless mode' },
          json: { type: 'boolean', description: 'Print result as JSON' },
        }),

        examples: [
          'kb release run',
          'kb release run --dry-run',
          'kb release run --yes',
          'kb release run --yes --no-verify',
          'kb release run --bump minor --yes',
          'kb release run --scope @my-org/core',
          'kb release run --skip-checks --skip-build',
          'kb release run --strict --json',
          'kb release run --channel canary --yes',
          'kb release run --flow platform --skip-publish --yes',
        ],
      },

      // release:publish - Publish packages to npm
      {
        path: 'release publish',
        category: 'Publish',
        describe: 'Publish packages to npm registry',
        operationType: 'execute' as const,
        longDescription: 'Smart npm publish with interactive 2FA support and better UX',

        handler: './cli/commands/publish.js#default',

        flags: defineCommandFlags({
          scope: { type: 'string', description: 'Package scope (glob pattern)' },
          otp: { type: 'string', description: 'One-time password (optional, will prompt if needed)' },
          'dry-run': { type: 'boolean', description: 'Simulate publish without actually publishing' },
          tag: { type: 'string', description: 'NPM dist-tag (default: latest)' },
          access: {
            type: 'string',
            choices: ['public', 'restricted'] as const,
            description: 'Package access level',
          },
          token: { type: 'string', description: 'NPM auth token (overrides NPM_TOKEN env)' },
          json: { type: 'boolean', description: 'Output in JSON format' },
        }),

        examples: [
          'kb release publish',
          'kb release publish --scope @kb-labs/core',
          'kb release publish --otp 123456',
          'kb release publish --dry-run',
          'kb release publish --tag next --access public',
        ],
      },

      // release:stage - Pack the currently-committed versions into real tarballs, once
      {
        path: 'release artifact create',
        category: 'Publish',
        describe: 'Pack the currently-committed package versions for a flow into real npm tarballs, once, for `release artifact publish` to ship',
        operationType: 'execute' as const,
        longDescription:
          'Produces the actual npm tarball artifacts for a flow\'s already-committed package.json versions ' +
          '— no re-bump, no rebuild. Writes a manifest.json (name/version/tarball/sha256) alongside the tarballs. ' +
          'Intended to run once in CI right after checking out a release tag; every `release artifact publish` registry then ' +
          'ships these exact bytes instead of re-packing independently. Not the same command as `release pack validate` ' +
          '(that one verifies proposed packages before a release is decided; this one packs an already-decided one).',

        handler: './cli/commands/stage.js#default',

        flags: defineCommandFlags({
          'release-tag': { type: 'string', description: 'Git tag to resolve {flow, channel} from (via release.flows[*].tagPattern) — alternative to --flow' },
          flow: { type: 'string', description: 'Named flow — selects packages the same way `release run --flow` does (e.g. excludes sdk from platform)' },
          'out-dir': { type: 'string', description: 'Output directory for tarballs + manifest.json (default: .kb/release/artifacts)' },
          json: { type: 'boolean', description: 'Output in JSON format' },
        }),

        examples: [
          'kb release artifact create --flow platform',
          'kb release artifact create --release-tag platform-v2.105.0',
          'kb release artifact create --flow sdk --out-dir .kb/release/artifacts',
        ],
      },

      // release:stage-plan - Publish a release plan's PLANNED versions to a
      // local staging registry, before Bump versions has run
      {
        path: 'release candidate publish',
        category: 'Publish',
        describe: 'Publish a release plan\'s planned package versions to a local staging registry (Verdaccio)',
        operationType: 'execute' as const,
        longDescription:
          'Runs BEFORE version bump, off the in-memory plan `release plan` already computed. Publishes each plan ' +
          'package at its PLANNED nextVersion — internal sibling dependencies rewritten to `^nextVersion` too — to ' +
          '--registry, so the `pack-install` Checks gate can verify cross-package dependencies against the version ' +
          'this release is about to ship instead of whatever is already live on npm. Distinct from `release artifact create`, ' +
          'which packs already-committed, already-bumped versions for CI delivery after approval.',

        handler: './cli/commands/stage-plan.js#default',

        flags: defineCommandFlags({
          'plan-path': { type: 'string', description: 'Path to the plan.json written by `release plan`' },
          registry: { type: 'string', description: 'Target staging registry URL (e.g. http://localhost:4873)' },
          flow: { type: 'string', description: 'Named flow — used only to resolve config for package discovery' },
          token: { type: 'string', description: 'Auth token to send (default: "verdaccio-local" — a placeholder; the staging registry allows anonymous publish)' },
          tag: { type: 'string', description: 'npm dist-tag to publish under (default: "latest")' },
          json: { type: 'boolean', description: 'Output in JSON format' },
        }),

        examples: [
          'kb release candidate publish --flow platform --plan-path .kb/release/plans/root/current/plan.json --registry http://localhost:4873',
        ],
      },

      // release:clean-install - Shared install-verification used by both
      // check-pack-install.sh and `release artifact create`
      {
        path: 'release clean install',
        category: 'Publish',
        describe: 'Install a packed tarball into a throwaway consumer and confirm it imports cleanly',
        operationType: 'execute' as const,
        longDescription:
          'Installs --tarball into a fresh, outside-the-workspace consumer project and confirms --name can be ' +
          'imported afterward. Shared by check-pack-install.sh (local release gate) and `release artifact create` (CI publish ' +
          'path) so both use identical verification — catches an already-published PEER dependency that is itself ' +
          'broken, which static manifest checks cannot see. Surfaces the real failure reason via @npmcli/arborist ' +
          'directly; plain `npm install` swallows this exact failure class as an unhandled rejection with no usable error.',

        handler: './cli/commands/verify-clean-install.js#default',

        flags: defineCommandFlags({
          tarball: { type: 'string', description: 'Path to the packed tarball to install' },
          name: { type: 'string', description: 'Package name to import after install' },
          registry: { type: 'string', description: 'Registry override for ALL dependency resolution (default: https://registry.npmjs.org) — e.g. a local staging Verdaccio' },
          json: { type: 'boolean', description: 'Output in JSON format' },
          'additional-tarballs': {
            type: 'string',
            description:
              'Comma-separated tarball paths for workspace siblings. Forces pnpm to install these exact local ' +
              'artifacts via pnpm.overrides instead of resolving the same package names from the real npm registry ' +
              '— required with --package-manager pnpm to avoid silently testing an already-published, possibly ' +
              'stale, version of an in-repo sibling.',
          },
          'package-manager': {
            type: 'string',
            description: '"pnpm" enables the additional-tarballs override path; "npm" (default) keeps the plain Arborist install.',
          },
        }),

        examples: [
          'kb release clean install --tarball ./kb-labs-sdk-2.115.0.tgz --name @kb-labs/sdk',
          'kb release clean install --tarball ./a.tgz --name @kb-labs/a --package-manager pnpm --additional-tarballs ./b.tgz,./c.tgz',
        ],
      },

      // release:promote - Promote an already-released version to npm
      {
        path: 'release stable publish',
        category: 'Publish',
        describe: 'Promote already-released package versions to npm (no re-bump, no rebuild)',
        operationType: 'execute' as const,
        longDescription:
          'Publishes the CURRENT on-disk package.json versions to npm — no version bump, no rebuild. ' +
          'Intended to run after `release run --channel stable` (typically targeting Verdaccio via ' +
          'config.registry): once that run is verified, `release stable publish` pushes the exact same, ' +
          'already-committed versions to npm under the stable dist-tag.',

        handler: './cli/commands/promote.js#default',

        flags: defineCommandFlags({
          scope: { type: 'string', description: 'Package scope (glob pattern)' },
          flow: { type: 'string', description: 'Named flow — selects packages the same way `release run --flow` does (e.g. excludes sdk from platform)' },
          tag: { type: 'string', description: 'npm dist-tag override (default: config.publish.stableTag, falls back to "latest")' },
          registry: { type: 'string', description: 'Destination registry URL (default: config.registry, then https://registry.npmjs.org)' },
          otp: { type: 'string', description: 'One-time password (optional, will prompt if needed)' },
          'dry-run': { type: 'boolean', description: 'Simulate promote without actually publishing' },
          access: {
            type: 'string',
            choices: ['public', 'restricted'] as const,
            description: 'Package access level',
          },
          token: { type: 'string', description: 'Registry auth token (overrides NPM_TOKEN and NODE_AUTH_TOKEN environment variables)' },
          json: { type: 'boolean', description: 'Output in JSON format' },
        }),

        examples: [
          'kb release stable publish',
          'kb release stable publish --flow platform',
          'kb release stable publish --flow sdk',
          'kb release stable publish --scope @kb-labs/core',
          'kb release stable publish --dry-run',
          'kb release stable publish --tag next',
        ],
      },

      // release:deliver - Verify and deliver an immutable candidate bundle to a declared target
      {
        path: 'release artifact publish',
        category: 'Publish',
        describe: 'Verify and deliver the exact tarballs in a sealed candidate bundle to a declared target',
        operationType: 'execute' as const,
        longDescription:
          'Delivery requires a named target declared in release.flows[flow].deliveryTargets and ships the exact tarballs in its npm/ directory to that target. ' +
          'Test targets accept verified canary and ungated candidates; public targets require a stable candidate with a passed release-case gate. ' +
          'Resolves {flow, channel} from --release-tag via release.flows[*].tagPattern so CI never needs to ' +
          'guess the flow itself — just pass the tag. Requires the expected bundle digest and candidate identity from outside ' +
          'the bundle, then validates the exact file set, tarball names, package manifest, and release index before publishing. ' +
          'Verifies each published package against that registry afterwards; ' +
          'never attempts unpublish on a verification failure.',

        handler: './cli/commands/deliver.js#default',

        flags: defineCommandFlags({
          'release-tag': { type: 'string', description: 'Git tag to resolve {flow, channel} from (via release.flows[*].tagPattern) — alternative to --flow' },
          flow: { type: 'string', description: 'Named flow — alternative to --release-tag' },
          'bundle-dir': { type: 'string', description: 'Downloaded candidate bundle root containing provenance.json, bundle.sha256, bundle.modes, and npm/ (default: .kb/release/bundle)' },
          'rc-workflow-run-id': { type: 'string', description: 'Trusted hosted candidate run ID for RC verification' },
          'rc-gate-run-id': { type: 'string', description: 'Trusted hosted gate run ID for RC verification' },
          'expected-digest': { type: 'string', required: true, description: 'Trusted SHA-256 candidate payload digest from outside the downloaded bundle' },
          'candidate-id': { type: 'string', required: true, description: 'Expected candidate id from the hosted build run' },
          commit: { type: 'string', required: true, description: 'Expected full candidate commit SHA from the hosted build run' },
          version: { type: 'string', required: true, description: 'Expected platform version from the hosted build run' },
          target: { type: 'string', required: true, description: 'Named delivery target from release.flows[flow].deliveryTargets, or independent Marketplace target plugin:<id> / adapter:<id>' },
          'package-dir': { type: 'string', description: 'Package directory containing package.json (used with --target plugin:<id> / adapter:<id>)' },
          tarball: { type: 'string', description: 'Packed tarball (.tgz) path (used with --target plugin:<id> / adapter:<id>)' },
          'registry-url': { type: 'string', description: 'Marketplace Registry URL override (defaults to $KB_REGISTRY_URL)' },
          'author-handle': { type: 'string', description: 'Marketplace Registry author handle override (defaults to $KB_REGISTRY_AUTHOR_HANDLE)' },
          channel: { type: 'string', choices: ['canary', 'stable'] as const, description: 'Target release channel for Marketplace publishing' },
          'compatibility-matrix': { type: 'string', description: 'Optional path to CompatibilityMatrix JSON verified before Marketplace publish' },
          'allow-breaking': { type: 'boolean', description: 'Confirm publishing when CompatibilityMatrix classifies as breaking-migration' },
          tag: { type: 'string', description: 'npm dist-tag override (default follows the candidate channel)' },
          otp: { type: 'string', description: 'One-time password (optional, will prompt if needed)' },
          'dry-run': { type: 'boolean', description: 'Simulate delivery without actually publishing' },
          access: {
            type: 'string',
            choices: ['public', 'restricted'] as const,
            description: 'Package access level',
          },
          json: { type: 'boolean', description: 'Output in JSON format' },
        }),

        examples: [
          'kb release artifact publish --flow platform --bundle-dir .kb/release/bundle --expected-digest "$EXPECTED_DIGEST" --candidate-id "$CANDIDATE_ID" --commit "$COMMIT" --version "$VERSION" --target kblabs',
        ],
      },

      // release:rollback - Rollback last release
      {
        path: 'release rollback',
        category: 'Utilities',
        describe: 'Rollback last release',
        operationType: 'mutate' as const,
        longDescription: 'Restore workspace state from backup snapshot',

        handler: './cli/commands/rollback.js#default',

        flags: defineCommandFlags({
          json: { type: 'boolean', description: 'Output in JSON format' },
        }),

        examples: ['kb release rollback', 'kb release rollback --json'],
      },

      // release:report - Show last release report
      {
        path: 'release report show',
        category: 'Utilities',
        describe: 'Show last release report',
        operationType: 'read' as const,
        longDescription: 'Display the most recent release execution report',

        handler: './cli/commands/report.js#default',

        flags: defineCommandFlags({
          json: { type: 'boolean', description: 'Output in JSON format' },
        }),

        examples: ['kb release report show', 'kb release report show --json'],
      },

      // release:status - What is actually stable vs. candidate right now
      {
        path: 'release status',
        category: 'Utilities',
        describe: 'Show what is actually stable vs. candidate for a flow (git tag, npm dist-tags, recent candidate CI)',
        operationType: 'read' as const,
        longDescription: 'Cross-checks the latest stable git tag against configured registry dist-tags and recent candidate CI runs, and flags drift — a tag or npm publish existing is not the same as a verified, promoted release.',

        handler: './cli/commands/status.js#default',

        flags: defineCommandFlags({
          flow: { type: 'string', description: 'Named release flow from release.flows (e.g. "platform", "sdk")', required: true },
          ci: { type: 'boolean', description: 'Include recent candidate CI run status (default: true)' },
          json: { type: 'boolean', description: 'Output in JSON format' },
        }),

        examples: ['kb release status --flow platform', 'kb release status --flow sdk --json'],
      },

      // release:changelog - Generate changelog
      {
        path: 'release changelog show',
        category: 'Utilities',
        describe: 'Generate changelog from conventional commits',
        operationType: 'read' as const,
        longDescription: 'Parse git history and generate changelog with conventional commits support',

        handler: './cli/commands/changelog.js#default',

        flags: defineCommandFlags({
          scope: { type: 'string', description: 'Filter to specific package' },
          flow: { type: 'string', description: 'Named release flow from release.flows' },
          from: { type: 'string', description: 'Start commit/tag' },
          to: { type: 'string', description: 'End commit/tag (default: HEAD)' },
          'since-tag': { type: 'string', description: 'Shorthand for --from <tag>' },
          format: {
            type: 'string',
            choices: ['json', 'md', 'both'] as const,
            default: 'both',
            description: 'Output format',
          },
          level: {
            type: 'string',
            choices: ['compact', 'standard', 'detailed'] as const,
            default: 'standard',
            description: 'Detail level',
          },
          template: {
            type: 'string',
            description:
              'Template name (builtin: corporate, corporate-ai, technical, compact) or custom path',
          },
          'breaking-only': { type: 'boolean', description: 'Show only breaking changes' },
          include: { type: 'string', description: 'Comma-separated types to include' },
          exclude: { type: 'string', description: 'Types to exclude' },
          'workspace-only': { type: 'boolean', description: 'Only workspace changelog' },
          'per-package': { type: 'boolean', description: 'Only per-package changelogs' },
          force: { type: 'boolean', description: 'Skip audit gate' },
          'allow-major': { type: 'boolean', description: 'Allow major bumps for experimental packages' },
          preid: { type: 'string', description: 'Pre-release identifier (rc, beta, alpha)' },
        }),

        examples: [
          'kb release changelog show',
          'kb release changelog show --from v1.0.0',
          'kb release changelog show --format md --level detailed',
          'kb release changelog show --template corporate-ai',
          'kb release changelog show --template ./my-template.ts',
          'kb release changelog show --breaking-only',
        ],
      },

      // release:verify - Validate release readiness
      {
        path: 'release validate',
        category: 'Validation',
        describe: 'Validate release readiness',
        operationType: 'analyze' as const,
        longDescription: 'Validate release readiness via flag gates (packages, breaking changes, commit types)',

        handler: './cli/commands/verify.js#default',

        flags: defineCommandFlags({
          'fail-if-empty': { type: 'boolean', description: 'Fail if no version bumps needed' },
          'fail-on-breaking': { type: 'boolean', description: 'Fail if breaking changes detected' },
          'allow-types': {
            type: 'string',
            description: 'Comma-separated types required (e.g., feat,fix)',
          },
          json: { type: 'boolean', description: 'Output in JSON format' },
        }),

        examples: [
          'kb release validate',
          'kb release validate --fail-if-empty',
          'kb release validate --allow-types feat,fix',
        ],
      },

      // release:checks - Run pre-release checks
      {
        path: 'release checks run',
        category: 'Validation',
        describe: 'Run pre-release checks from release config',
        operationType: 'analyze' as const,
        longDescription: 'Execute custom checks defined in release config (lint, test, audit, etc.)',

        handler: './cli/commands/checks.js#default',

        flags: defineCommandFlags({
          scope: { type: 'string', description: 'Package scope (glob pattern)' },
          flow: { type: 'string', description: 'Named release flow from release.flows' },
          only: { type: 'string', description: 'Comma-separated check ids to run exclusively (also runs checks marked disabled, e.g. pack-install-per-package for debugging)' },
          preflight: { type: 'boolean', description: 'Run the release doctor first and stop before checks if the environment is broken' },
          'net-offset': { type: 'number', description: 'kb-dev network offset for the staging registry (used with --preflight)' },
          json: { type: 'boolean', description: 'Output in JSON format' },
        }),

        examples: [
          'kb release checks run',
          'kb release checks run --scope @my-org/core',
          'kb release checks run --json',
        ],
      },

      // release:doctor - Seconds-fast environment gate before checks
      {
        path: 'release doctor',
        category: 'Validation',
        describe: 'Check the release environment before running the long checks stage',
        operationType: 'analyze' as const,
        longDescription:
          'Read-only: verifies the release branch, clean working tree, Docker, local staging registry, npm registry, ' +
          'GitHub auth and stable-tag/npm baseline drift. Never starts anything; prints the exact command to fix a broken environment.',

        handler: './cli/commands/doctor.js#default',

        flags: defineCommandFlags({
          flow: { type: 'string', description: 'Named release flow; enables the baseline drift check' },
          branch: { type: 'string', description: 'Branch releases must start from (default: master)' },
          'net-offset': { type: 'number', description: 'kb-dev network offset used to derive the staging registry port (default: $KB_NET_OFFSET or 0)' },
          'staging-registry': { type: 'string', description: 'Staging registry URL override (default: $KB_RELEASE_STAGING_REGISTRY or http://localhost:<4873+offset>)' },
          json: { type: 'boolean', description: 'Output in JSON format' },
        }),

        examples: [
          'kb release doctor --flow platform',
          'kb release doctor --flow platform --net-offset 100 --json',
        ],
      },

      // release:build - Build packages
      {
        path: 'release build run',
        category: 'Publish',
        describe: 'Build packages from release plan',
        operationType: 'execute' as const,
        longDescription: 'Build all packages in plan into temp dir then atomically swap dist/',

        handler: './cli/commands/build.js#default',

        flags: defineCommandFlags({
          scope: { type: 'string', description: 'Package scope (glob pattern)' },
          flow: { type: 'string', description: 'Named release flow from release.flows' },
          json: { type: 'boolean', description: 'Output in JSON format' },
        }),

        examples: [
          'kb release build run',
          'kb release build run --scope platform',
          'kb release build run --json',
        ],
      },

      // release:pack - Verify npm artifacts
      {
        path: 'release pack validate',
        category: 'Publish',
        describe: 'Verify built package artifacts via npm pack',
        operationType: 'execute' as const,
        longDescription: 'Run npm pack checks: directory imports, test file leaks, missing exports, syntax errors',

        handler: './cli/commands/pack.js#default',

        flags: defineCommandFlags({
          scope: { type: 'string', description: 'Package scope (glob pattern)' },
          json: { type: 'boolean', description: 'Output in JSON format' },
        }),

        examples: [
          'kb release pack validate',
          'kb release pack validate --scope @my-org/core',
          'kb release pack validate --json',
        ],
      },

      // release:version - Bump package.json versions
      {
        path: 'release version update',
        category: 'Publish',
        describe: 'Bump package.json versions per release plan',
        operationType: 'mutate' as const,
        longDescription: 'Update version fields in package.json files based on computed plan',

        handler: './cli/commands/version.js#default',

        flags: defineCommandFlags({
          scope: { type: 'string', description: 'Package scope (glob pattern)' },
          flow: { type: 'string', description: 'Named release flow from release.flows' },
          bump: {
            type: 'string',
            choices: ['patch', 'minor', 'major', 'auto'] as const,
            default: 'auto',
            description: 'Version bump override',
          },
          channel: {
            type: 'string',
            choices: ['stable', 'canary'] as const,
            default: 'stable',
            description: 'Release channel — must match the channel `release plan` used, so a stale/rejected persisted plan is recomputed under the same channel instead of silently falling back to stable',
          },
          'dry-run': { type: 'boolean', description: 'Show what would be bumped without writing' },
          json: { type: 'boolean', description: 'Output in JSON format' },
        }),

        examples: [
          'kb release version update',
          'kb release version update --bump minor',
          'kb release version update --channel canary',
          'kb release version update --dry-run',
          'kb release version update --scope platform --json',
        ],
      },

      // release:git - Commit, tag, push
      {
        path: 'release git commit',
        category: 'Publish',
        describe: 'Commit, tag, and push release changes',
        operationType: 'mutate' as const,
        longDescription: 'Create release commit, create version tags, and push to remote',

        handler: './cli/commands/git.js#default',

        flags: defineCommandFlags({
          scope: { type: 'string', description: 'Package scope (glob pattern)' },
          flow: { type: 'string', description: 'Named release flow from release.flows' },
          bump: {
            type: 'string',
            choices: ['patch', 'minor', 'major', 'auto'] as const,
            description: 'Version bump override (used to reload plan)',
          },
          channel: {
            type: 'string',
            choices: ['stable', 'canary'] as const,
            default: 'stable',
            description: 'Release channel — must match the channel `release plan`/`release version update` used, so a stale/rejected persisted plan is recomputed under the same channel instead of silently falling back to stable',
          },
          'dry-run': { type: 'boolean', description: 'Skip git operations' },
          'no-verify': { type: 'boolean', description: 'Pass --no-verify to git push' },
          json: { type: 'boolean', description: 'Output in JSON format' },
        }),

        examples: [
          'kb release git commit',
          'kb release git commit --scope platform',
          'kb release git commit --dry-run',
          'kb release git commit --no-verify --json',
        ],
      },

      // release:train:plan - Build a sealed 4-track release train plan
      {
        path: 'release train plan',
        category: 'Release Train',
        describe: 'Build a 4-track release train plan (platform, 8 GHCR images, native, changed-only marketplace)',
        operationType: 'analyze' as const,
        longDescription: 'Computes a sealed kb.release-train/1 manifest with breaking-change overrides, compatibility matrix, and planSha256.',

        handler: './cli/commands/train/plan.js#default',

        flags: defineCommandFlags({
          channel: {
            type: 'string',
            choices: ['canary', 'stable'] as const,
            required: true,
            description: 'Release train channel (canary forbids :latest and requires prerelease versions)',
          },
          version: { type: 'string', required: true, description: 'Target platform SemVer version' },
          commit: { type: 'string', description: 'Source commit SHA (defaults to HEAD)' },
          'sdk-version': { type: 'string', description: 'SDK version for the compatibility matrix' },
          'previous-train': { type: 'string', description: 'Previous promoted train ID' },
          'previous-commit': { type: 'string', description: 'Previous promoted commit SHA' },
          'build-number': { type: 'number', description: 'Canary build number for Marketplace prerelease versions' },
          breaking: { type: 'array', description: 'Repeatable explicit breaking change mark: <target[:reason]>' },
          'non-breaking': { type: 'array', description: 'Repeatable explicit non-breaking override: <target>' },
          json: { type: 'boolean', description: 'Output a single JSON envelope' },
        }),

        examples: [
          'kb release train plan --channel canary --version 1.8.0-canary.42',
          'kb release train plan --channel stable --version 1.8.0 --breaking platform:new-manifest --json',
        ],
      },

      // release:train:changelog - Generate deterministic train changelog
      {
        path: 'release train changelog show',
        category: 'Release Train',
        describe: 'Generate deterministic changelog, breaking changes, and compatibility matrix for a train',
        operationType: 'read' as const,
        longDescription: 'Reuses changelog-generator and git-range, groups changes by artifact track and package, and seals changelogSha256.',

        handler: './cli/commands/train/changelog.js#default',

        flags: defineCommandFlags({
          plan: { type: 'string', required: true, description: 'Release train ID' },
          from: { type: 'string', description: 'Start commit/ref (defaults to previous channel SHA)' },
          to: { type: 'string', description: 'End commit/ref (defaults to plan commit)' },
          template: { type: 'string', description: 'Changelog template name or path' },
          locale: { type: 'string', choices: ['en', 'ru'] as const, description: 'Changelog locale' },
          'use-llm': { type: 'boolean', description: 'Enable optional LLM enhancement with deterministic fallback' },
          breaking: { type: 'array', description: 'Repeatable explicit breaking change mark: <target[:reason]>' },
          'non-breaking': { type: 'array', description: 'Repeatable explicit non-breaking override: <target>' },
          json: { type: 'boolean', description: 'Output a single JSON envelope' },
        }),

        examples: [
          'kb release train changelog show --plan platform-1.8.0-canary.42-abc1234',
          'kb release train changelog show --plan platform-1.8.0-abc1234 --non-breaking @kb-labs/mind --json',
        ],
      },

      // release:train:dry:run - Rehearse all 4 tracks with zero mutations
      {
        path: 'release train dry run',
        category: 'Release Train',
        describe: 'Rehearse all 4 release train tracks in non-mutating mode (zero credentials)',
        operationType: 'analyze' as const,
        longDescription: 'Simulates marketplace, images, native, and platform tracks with zero mutations and zero publishing credentials.',

        handler: './cli/commands/train/dry-run.js#default',

        flags: defineCommandFlags({
          plan: { type: 'string', required: true, description: 'Release train ID' },
          json: { type: 'boolean', description: 'Output a single JSON envelope' },
        }),

        examples: ['kb release train dry run --plan platform-1.8.0-canary.42-abc1234 --json'],
      },

      // release:train:run - Execute an approved release train
      {
        path: 'release train run',
        category: 'Release Train',
        describe: 'Execute an approved release train (requires approval bound to planSha256)',
        operationType: 'execute' as const,
        longDescription: 'Requires explicit human approval digest matching { planSha256, commit, channel, versions }.',

        handler: './cli/commands/train/run.js#default',

        flags: defineCommandFlags({
          plan: { type: 'string', required: true, description: 'Release train ID' },
          approval: { type: 'string', description: 'Approval JSON payload or path to JSON file' },
          executor: {
            type: 'string',
            choices: ['github', 'stub'] as const,
            description: 'Track executor ("github" dispatches GitHub Actions; "stub" runs non-persisting simulation)',
          },
          repo: { type: 'string', description: 'GitHub repository override (owner/name)' },
          json: { type: 'boolean', description: 'Output a single JSON envelope' },
        }),

        examples: ['kb release train run --plan platform-1.8.0-abc1234 --executor github --approval ./approval.json --json'],
      },

      // release:train:status - Read-only status & track summary
      {
        path: 'release train status',
        category: 'Release Train',
        describe: 'Show read-only release train status and 4-track summary',
        operationType: 'read' as const,

        handler: './cli/commands/train/status.js#default',

        flags: defineCommandFlags({
          plan: { type: 'string', description: 'Release train ID' },
          watch: { type: 'boolean', description: 'Watch mode indicator' },
          json: { type: 'boolean', description: 'Output a single JSON envelope' },
        }),

        examples: ['kb release train status --plan platform-1.8.0-canary.42-abc1234 --json'],
      },

      // release:train:resume - Idempotently resume from checkpoint
      {
        path: 'release train resume run',
        category: 'Release Train',
        describe: 'Idempotently resume a release train from its last completed track checkpoint',
        operationType: 'execute' as const,

        handler: './cli/commands/train/resume.js#default',

        flags: defineCommandFlags({
          plan: { type: 'string', required: true, description: 'Release train ID' },
          approval: { type: 'string', description: 'Approval JSON payload or path to JSON file' },
          executor: {
            type: 'string',
            choices: ['github', 'stub'] as const,
            description: 'Track executor ("github" dispatches GitHub Actions; "stub" runs non-persisting simulation)',
          },
          repo: { type: 'string', description: 'GitHub repository override (owner/name)' },
          json: { type: 'boolean', description: 'Output a single JSON envelope' },
        }),

        examples: ['kb release train resume run --plan platform-1.8.0-abc1234 --executor github --approval ./approval.json --json'],
      },

      // release:train:rollback - Record rollback receipt & restore previous pointers
      {
        path: 'release train rollback',
        category: 'Release Train',
        describe: 'Restore previous channel pointers and record a kb.release-train-rollback/1 receipt',
        operationType: 'mutate' as const,

        handler: './cli/commands/train/rollback.js#default',

        flags: defineCommandFlags({
          plan: { type: 'string', required: true, description: 'Release train ID' },
          approval: { type: 'string', description: 'Approval JSON payload or path to JSON file' },
          reason: { type: 'string', description: 'Reason for rollback' },
          'requested-by': { type: 'string', description: 'Operator identity requesting rollback' },
          json: { type: 'boolean', description: 'Output a single JSON envelope' },
        }),

        examples: ['kb release train rollback --plan platform-1.8.0-abc1234 --approval ./approval.json --reason "smoke regression" --json'],
      },

      // release:versions:list
      {
        path: 'release versions list',
        category: 'Control Plane',
        describe: 'List synced published versions and channel pointers',
        operationType: 'read' as const,
        handler: './cli/commands/versions-list.js#default',
        flags: defineCommandFlags({
          channel: { type: 'string', choices: ['stable', 'canary', 'rc', 'candidate'] as const, description: 'Filter by release channel' },
          scope: { type: 'string', description: 'Filter by scope (default: platform)' },
          limit: { type: 'number', description: 'Maximum rows to return' },
          json: { type: 'boolean', description: 'Output a single JSON envelope' },
        }),
        examples: ['kb release versions list --json', 'kb release versions list --channel stable'],
      },

      // release:versions:sync
      {
        path: 'release versions update',
        category: 'Control Plane',
        describe: 'Sync published versions from npm dist-tags, GitHub Releases, and GitHub Actions',
        operationType: 'analyze' as const,
        handler: './cli/commands/versions-sync.js#default',
        flags: defineCommandFlags({
          repo: { type: 'string', description: 'GitHub repository (owner/name)' },
          'registry-url': { type: 'string', description: 'npm registry URL' },
          package: { type: 'string', description: 'Anchor package name for dist-tags' },
          limit: { type: 'number', description: 'Maximum releases/runs to fetch' },
          json: { type: 'boolean', description: 'Output a single JSON envelope' },
        }),
        examples: ['kb release versions update --json'],
      },

      // release:versions:promote
      {
        path: 'release versions publish',
        category: 'Control Plane',
        describe: 'Dispatch approval-bound promotion workflow for a verified candidate version',
        operationType: 'execute' as const,
        handler: './cli/commands/versions-promote.js#default',
        flags: defineCommandFlags({
          version: { type: 'string', required: true, description: 'Exact version to promote' },
          target: { type: 'string', required: true, choices: ['canary', 'stable'] as const, description: 'Target channel' },
          'candidate-run-id': { type: 'string', required: true, description: 'GitHub Actions candidate build run ID' },
          'candidate-id': { type: 'string', required: true, description: 'Candidate identifier' },
          commit: { type: 'string', required: true, description: 'Full 40-char commit SHA' },
          digest: { type: 'string', required: true, description: 'Expected bundle SHA-256 hex digest' },
          'approved-by': { type: 'string', required: true, description: 'Human operator approving promotion' },
          'plan-sha256': { type: 'string', description: 'Optional sealed train planSha256' },
          repo: { type: 'string', description: 'GitHub repository (owner/name)' },
          json: { type: 'boolean', description: 'Output a single JSON envelope' },
        }),
      },

      // release:versions:smoke
      {
        path: 'release versions validate',
        category: 'Control Plane',
        describe: 'Run non-mutating public registry smoke check for a published version',
        operationType: 'analyze' as const,
        handler: './cli/commands/versions-smoke.js#default',
        flags: defineCommandFlags({
          version: { type: 'string', required: true, description: 'Version to smoke test' },
          'registry-url': { type: 'string', description: 'Public npm registry URL' },
          'live-llm': { type: 'boolean', description: 'Run live LLM smoke checks' },
          repo: { type: 'string', description: 'GitHub repository (owner/name)' },
          json: { type: 'boolean', description: 'Output a single JSON envelope' },
        }),
      },

      // release:runs:list
      {
        path: 'release runs list',
        category: 'Control Plane',
        describe: 'List tracked GitHub Actions release workflow runs',
        operationType: 'read' as const,
        handler: './cli/commands/runs-list.js#default',
        flags: defineCommandFlags({
          workflow: { type: 'string', description: 'Filter by workflow name' },
          version: { type: 'string', description: 'Filter by version' },
          'train-id': { type: 'string', description: 'Filter by release train ID' },
          limit: { type: 'number', description: 'Maximum runs to return' },
          json: { type: 'boolean', description: 'Output a single JSON envelope' },
        }),
      },

      // release:reliability:show
      {
        path: 'release reliability show',
        category: 'Control Plane',
        describe: 'Show release reliability metrics, failure taxonomy, and attempt-level execution history',
        operationType: 'analyze' as const,
        handler: './cli/commands/reliability.js#default',
        flags: defineCommandFlags({
          window: {
            type: 'string',
            choices: ['7d', '30d', '90d'] as const,
            default: '30d',
            description: 'Aggregation window',
          },
          channel: {
            type: 'string',
            choices: ['stable', 'canary', 'rc', 'candidate', 'unknown'] as const,
            description: 'Filter by release channel',
          },
          operation: {
            type: 'string',
            choices: ['plan', 'build', 'verify', 'stage', 'publish', 'promote', 'smoke', 'rollback', 'train', 'unknown'] as const,
            description: 'Filter by release operation',
          },
          track: {
            type: 'string',
            choices: ['npm', 'images', 'binaries', 'native', 'marketplace', 'platform', 'other'] as const,
            description: 'Filter by artifact track',
          },
          scope: { type: 'string', description: 'Filter by project scope' },
          repo: { type: 'string', description: 'GitHub repository override (owner/name)' },
          sync: { type: 'boolean', description: 'Sync local artifacts and GitHub Actions attempts before computing analytics' },
          limit: { type: 'number', description: 'Maximum executions to fetch/return (default: 60)' },
          json: { type: 'boolean', description: 'Output a single JSON envelope' },
        }),
        examples: [
          'kb release reliability show --window 30d',
          'kb release reliability show --window 30d --channel canary --operation publish --sync --limit 60 --json',
        ],
      },
    ],
  },

  // REST API routes - V3 format (scope-based architecture)
  rest: {
    basePath: RELEASE_BASE_PATH,
    routes: [
      // GET /scopes - List available release scopes
      {
        method: 'GET',
        path: RELEASE_ROUTES.SCOPES,
        handler: './rest/handlers/scopes-handler.js#default',
        output: {
          zod: '@kb-labs/release/contracts#ScopesResponseSchema',
        },
      },
      // GET /status - Get release status for a scope
      {
        method: 'GET',
        path: RELEASE_ROUTES.STATUS,
        handler: './rest/handlers/status-handler.js#default',
        output: {
          zod: '@kb-labs/release/contracts#StatusResponseSchema',
        },
      },
      // GET /plan - Get current release plan for a scope
      {
        method: 'GET',
        path: RELEASE_ROUTES.PLAN,
        handler: './rest/handlers/plan-handler.js#default',
        input: {
          zod: '@kb-labs/release/contracts#PlanInputSchema',
        },
        output: {
          zod: '@kb-labs/release/contracts#PlanResponseSchema',
        },
      },
      // POST /generate - Generate release plan (LLM)
      {
        method: 'POST',
        path: RELEASE_ROUTES.GENERATE,
        handler: './rest/handlers/generate-handler.js#default',
        input: {
          zod: '@kb-labs/release/contracts#GeneratePlanRequestSchema',
        },
        output: {
          zod: '@kb-labs/release/contracts#GeneratePlanResponseSchema',
        },
        timeoutMs: 120000, // 2 minutes for LLM analysis
      },
      // DELETE /plan - Reset release plan
      {
        method: 'DELETE',
        path: RELEASE_ROUTES.RESET,
        handler: './rest/handlers/reset-handler.js#default',
        input: {
          zod: '@kb-labs/release/contracts#ResetPlanRequestSchema',
        },
        output: {
          zod: '@kb-labs/release/contracts#ResetPlanResponseSchema',
        },
      },
      // GET /changelog - Get changelog for a scope
      {
        method: 'GET',
        path: RELEASE_ROUTES.CHANGELOG,
        handler: './rest/handlers/changelog-handler.js#default',
        input: {
          zod: '@kb-labs/release/contracts#ChangelogInputSchema',
        },
        output: {
          zod: '@kb-labs/release/contracts#ChangelogResponseSchema',
        },
      },
      // POST /changelog/generate - Generate changelog (LLM)
      {
        method: 'POST',
        path: RELEASE_ROUTES.CHANGELOG_GENERATE,
        handler: './rest/handlers/changelog-generate-handler.js#default',
        input: {
          zod: '@kb-labs/release/contracts#GenerateChangelogRequestSchema',
        },
        output: {
          zod: '@kb-labs/release/contracts#GenerateChangelogResponseSchema',
        },
        timeoutMs: 120000, // 2 minutes for LLM generation
      },
      // POST /changelog/save - Save edited changelog
      {
        method: 'POST',
        path: RELEASE_ROUTES.CHANGELOG_SAVE,
        handler: './rest/handlers/changelog-save-handler.js#default',
        input: {
          zod: '@kb-labs/release/contracts#SaveChangelogRequestSchema',
        },
        output: {
          zod: '@kb-labs/release/contracts#SaveChangelogResponseSchema',
        },
      },
      // POST /run - Execute release process
      {
        method: 'POST',
        path: RELEASE_ROUTES.RUN,
        handler: './rest/handlers/run-handler.js#default',
        input: {
          zod: '@kb-labs/release/contracts#RunReleaseRequestSchema',
        },
        output: {
          zod: '@kb-labs/release/contracts#RunReleaseResponseSchema',
        },
        timeoutMs: 300000, // 5 minutes for release execution
      },
      // GET /report - Get latest release report
      {
        method: 'GET',
        path: RELEASE_ROUTES.REPORT,
        handler: './rest/handlers/report-handler.js#default',
        output: {
          zod: '@kb-labs/release/contracts#ReportResponseSchema',
        },
      },
      // GET /history - Get release history
      {
        method: 'GET',
        path: RELEASE_ROUTES.HISTORY,
        handler: './rest/handlers/history-handler.js#default',
        output: {
          zod: '@kb-labs/release/contracts#HistoryResponseSchema',
        },
      },
      // GET /history/:id/report - Get historical release report
      {
        method: 'GET',
        path: RELEASE_ROUTES.HISTORY_REPORT,
        handler: './rest/handlers/history-report-handler.js#default',
        output: {
          zod: '@kb-labs/release/contracts#HistoryReportResponseSchema',
        },
      },
      // GET /history/:id/plan - Get historical release plan
      {
        method: 'GET',
        path: RELEASE_ROUTES.HISTORY_PLAN,
        handler: './rest/handlers/history-plan-handler.js#default',
        output: {
          zod: '@kb-labs/release/contracts#HistoryPlanResponseSchema',
        },
      },
      // GET /history/:id/changelog - Get historical changelog
      {
        method: 'GET',
        path: RELEASE_ROUTES.HISTORY_CHANGELOG,
        handler: './rest/handlers/history-changelog-handler.js#default',
        output: {
          zod: '@kb-labs/release/contracts#HistoryChangelogResponseSchema',
        },
      },
      // GET /git-timeline - Get git commit timeline and version preview
      {
        method: 'GET',
        path: RELEASE_ROUTES.GIT_TIMELINE,
        handler: './rest/handlers/git-timeline-handler.js#default',
        output: {
          zod: '@kb-labs/release/contracts#GitTimelineResponseSchema',
        },
      },
      // GET /preview - Preview package contents before publish
      {
        method: 'GET',
        path: RELEASE_ROUTES.PREVIEW,
        handler: './rest/handlers/preview-handler.js#default',
        output: {
          zod: '@kb-labs/release/contracts#PreviewResponseSchema',
        },
      },
      // POST /build - Trigger package build
      {
        method: 'POST',
        path: RELEASE_ROUTES.BUILD,
        handler: './rest/handlers/build-handler.js#default',
        input: {
          zod: '@kb-labs/release/contracts#BuildRequestSchema',
        },
        output: {
          zod: '@kb-labs/release/contracts#BuildResponseSchema',
        },
        timeoutMs: 300000, // 5 minutes for build
      },
      // GET /checklist - Get unified release checklist status
      {
        method: 'GET',
        path: RELEASE_ROUTES.CHECKLIST,
        handler: './rest/handlers/checklist-handler.js#default',
        output: {
          zod: '@kb-labs/release/contracts#ReleaseChecklistSchema',
        },
      },
      // GET /checks - Get list of configured checks (without running them)
      {
        method: 'GET',
        path: RELEASE_ROUTES.CHECKS,
        handler: './rest/handlers/get-checks-handler.js#default',
        output: {
          zod: '@kb-labs/release/contracts#GetChecksResponseSchema',
        },
      },
      // POST /checks/run - Run pre-release checks from kb.config.json release.checks
      {
        method: 'POST',
        path: RELEASE_ROUTES.CHECKS_RUN,
        handler: './rest/handlers/run-checks-handler.js#default',
        input: {
          zod: '@kb-labs/release/contracts#RunChecksRequestSchema',
        },
        output: {
          zod: '@kb-labs/release/contracts#RunChecksResponseSchema',
        },
        timeoutMs: 600000, // 10 minutes - all checks combined
      },

      // === Unified Release Train REST routes ===
      // POST /trains/plan
      {
        method: 'POST',
        path: RELEASE_ROUTES.TRAIN_PLAN,
        handler: './rest/handlers/train-plan-handler.js#default',
        input: {
          zod: '@kb-labs/release/contracts#TrainPlanRequestSchema',
        },
        output: {
          zod: '@kb-labs/release/contracts#TrainPlanResponseSchema',
        },
      },
      // GET /trains/:id/changelog
      {
        method: 'GET',
        path: RELEASE_ROUTES.TRAIN_CHANGELOG,
        handler: './rest/handlers/train-changelog-handler.js#default',
        input: {
          zod: '@kb-labs/release/contracts#TrainChangelogQuerySchema',
        },
        output: {
          zod: '@kb-labs/release/contracts#TrainChangelogResponseSchema',
        },
        timeoutMs: 120000,
      },
      // POST /trains/:id/dry-run
      {
        method: 'POST',
        path: RELEASE_ROUTES.TRAIN_DRY_RUN,
        handler: './rest/handlers/train-dry-run-handler.js#default',
        output: {
          zod: '@kb-labs/release/contracts#TrainDryRunResponseSchema',
        },
      },
      // GET /trains/:id
      {
        method: 'GET',
        path: RELEASE_ROUTES.TRAIN_STATUS,
        handler: './rest/handlers/train-status-handler.js#default',
        output: {
          zod: '@kb-labs/release/contracts#TrainStatusResponseSchema',
        },
      },
      // POST /trains/:id/run
      {
        method: 'POST',
        path: RELEASE_ROUTES.TRAIN_RUN,
        handler: './rest/handlers/train-run-handler.js#default',
        input: {
          zod: '@kb-labs/release/contracts#TrainRunRequestSchema',
        },
        output: {
          zod: '@kb-labs/release/contracts#TrainRunResponseSchema',
        },
        timeoutMs: 300000,
      },
      // POST /trains/:id/resume
      {
        method: 'POST',
        path: RELEASE_ROUTES.TRAIN_RESUME,
        handler: './rest/handlers/train-resume-handler.js#default',
        input: {
          zod: '@kb-labs/release/contracts#TrainRunRequestSchema',
        },
        output: {
          zod: '@kb-labs/release/contracts#TrainRunResponseSchema',
        },
        timeoutMs: 300000,
      },
      // POST /trains/:id/rollback
      {
        method: 'POST',
        path: RELEASE_ROUTES.TRAIN_ROLLBACK,
        handler: './rest/handlers/train-rollback-handler.js#default',
        input: {
          zod: '@kb-labs/release/contracts#TrainRollbackRequestSchema',
        },
        output: {
          zod: '@kb-labs/release/contracts#TrainRollbackResponseSchema',
        },
      },
      // GET /versions
      {
        method: 'GET',
        path: RELEASE_ROUTES.VERSIONS,
        handler: './rest/handlers/versions-handler.js#default',
        output: {
          zod: '@kb-labs/release/contracts#VersionsListResponseSchema',
        },
      },
      // POST /versions/sync
      {
        method: 'POST',
        path: RELEASE_ROUTES.VERSIONS_SYNC,
        handler: './rest/handlers/versions-sync-handler.js#default',
        input: {
          zod: '@kb-labs/release/contracts#VersionsSyncRequestSchema',
        },
        output: {
          zod: '@kb-labs/release/contracts#VersionsSyncResponseSchema',
        },
        timeoutMs: 120000,
      },
      // POST /versions/:version/promote
      {
        method: 'POST',
        path: RELEASE_ROUTES.VERSION_PROMOTE,
        handler: './rest/handlers/version-promote-handler.js#default',
        input: {
          zod: '@kb-labs/release/contracts#VersionPromoteRequestSchema',
        },
        output: {
          zod: '@kb-labs/release/contracts#VersionPromoteResponseSchema',
        },
        timeoutMs: 120000,
      },
      // POST /versions/:version/smoke
      {
        method: 'POST',
        path: RELEASE_ROUTES.VERSION_SMOKE,
        handler: './rest/handlers/version-smoke-handler.js#default',
        input: {
          zod: '@kb-labs/release/contracts#VersionSmokeRequestSchema',
        },
        output: {
          zod: '@kb-labs/release/contracts#VersionSmokeResponseSchema',
        },
        timeoutMs: 120000,
      },
      // GET /runs
      {
        method: 'GET',
        path: RELEASE_ROUTES.RUNS,
        handler: './rest/handlers/runs-handler.js#default',
        output: {
          zod: '@kb-labs/release/contracts#ReleaseRunsListResponseSchema',
        },
      },
      // GET /reliability
      {
        method: 'GET',
        path: RELEASE_ROUTES.RELIABILITY,
        handler: './rest/handlers/reliability-handler.js#default',
        output: {
          zod: '@kb-labs/release/contracts#ReliabilityAnalyticsResponseSchema',
        },
      },
      // POST /reliability/sync
      {
        method: 'POST',
        path: RELEASE_ROUTES.RELIABILITY_SYNC,
        handler: './rest/handlers/reliability-sync-handler.js#default',
        input: {
          zod: '@kb-labs/release/contracts#ReliabilitySyncRequestSchema',
        },
        output: {
          zod: '@kb-labs/release/contracts#ReliabilitySyncResponseSchema',
        },
        timeoutMs: 120000,
      },
      // GET /settings
      {
        method: 'GET',
        path: RELEASE_ROUTES.SETTINGS,
        handler: './rest/handlers/settings-get-handler.js#default',
        output: {
          zod: '@kb-labs/release/contracts#ReleaseSettingsResponseSchema',
        },
      },
      // PUT /settings
      {
        method: 'PUT',
        path: RELEASE_ROUTES.SETTINGS,
        handler: './rest/handlers/settings-save-handler.js#default',
        input: {
          zod: '@kb-labs/release/contracts#ReleaseSettingsSchema',
        },
        output: {
          zod: '@kb-labs/release/contracts#ReleaseSettingsResponseSchema',
        },
      },
      // POST /settings/discover-workflows
      {
        method: 'POST',
        path: RELEASE_ROUTES.SETTINGS_DISCOVER_WORKFLOWS,
        handler: './rest/handlers/settings-discover-workflows-handler.js#default',
        input: {
          zod: '@kb-labs/release/contracts#DiscoverWorkflowsRequestSchema',
        },
        output: {
          zod: '@kb-labs/release/contracts#DiscoverWorkflowsResponseSchema',
        },
        timeoutMs: 60000,
      },
    ],
  },

  // Studio V2 — Module Federation pages
  studio: {
    version: 2 as const,
    remoteName: 'releasePlugin',
    navigation: { section: 'delivery' as const },
    panel: { entry: './NavigationPanel' },
    pages: [
      {
        id: 'release.overview',
        title: 'Releases',
        icon: 'RocketOutlined',
        route: '/p/release',
        entry: './ReleasePage',
        order: 1,
      },
      {
        id: 'release.versions',
        title: 'Versions',
        icon: 'TagOutlined',
        route: '/p/release/versions',
        entry: './VersionsPage',
        order: 2,
      },
      {
        id: 'release.reliability',
        title: 'Reliability',
        icon: 'LineChartOutlined',
        route: '/p/release/reliability',
        entry: './ReliabilityPage',
        order: 3,
      },
      {
        id: 'release.prepare',
        title: 'Prepare',
        icon: 'PlayCircleOutlined',
        route: '/p/release/prepare',
        entry: './PreparePage',
        order: 4,
      },
      {
        id: 'release.settings',
        title: 'Settings',
        icon: 'SettingOutlined',
        route: '/p/release/settings',
        entry: './SettingsPage',
        order: 5,
      },
    ],
    menus: [
      {
        id: 'release',
        label: 'Releases',
        icon: 'RocketOutlined',
        target: 'release.overview',
        order: 60,
      },
      {
        id: 'release.overview',
        label: 'Releases',
        parentId: 'release',
        target: 'release.overview',
        order: 1,
      },
      {
        id: 'release.reliability',
        label: 'Reliability',
        parentId: 'release',
        target: 'release.reliability',
        order: 2,
      },
      {
        id: 'release.settings',
        label: 'Settings',
        parentId: 'release',
        target: 'release.settings',
        order: 3,
      },
    ],
  },

  // Studio widgets (legacy - commented out, using new UI integration)
  // studio_legacy: {
  //   widgets: [
  //     {
  //       id: 'release.plan',
  //       kind: 'infopanel',
  //       title: 'Latest Release Plan',
  //       description: 'Shows the most recent release plan generated via `kb release plan`.',
  //       data: {
  //         source: {
  //           type: 'rest',
  //           routeId: 'plan/latest',
  //           method: 'GET',
  //         },
  //       },
  //       layoutHint: {
  //         w: 4,
  //         h: 5,
  //         minW: 3,
  //         minH: 3,
  //       },
  //     },
  //     {
  //       id: 'release.report',
  //       kind: 'cardlist',
  //       title: 'Release Report',
  //       description: 'Status of the last release execution.',
  //       data: {
  //         source: {
  //           type: 'rest',
  //           routeId: 'report/latest',
  //           method: 'GET',
  //         },
  //       },
  //       options: {
  //         layout: 'list',
  //       },
  //       layoutHint: {
  //         w: 4,
  //         h: 4,
  //         minW: 3,
  //         minH: 3,
  //       },
  //     },
  //   ],
  //   menus: [
  //     {
  //       id: 'release-menu',
  //       label: 'Release',
  //       icon: 'RocketOutlined',
  //       target: '/plugins/release/dashboard',
  //       order: 0,
  //     },
  //     {
  //       id: 'release-dashboard',
  //       label: 'Dashboard',
  //       icon: 'DashboardOutlined',
  //       parentId: 'release-menu',
  //       target: '/plugins/release/dashboard',
  //       order: 1,
  //     },
  //   ],
  //   layouts: [
  //     {
  //       id: 'release.dashboard',
  //       kind: 'grid',
  //       title: 'Release Dashboard',
  //       description: 'Overview of release planning and execution.',
  //       config: {
  //         cols: { sm: 2, md: 4, lg: 6 },
  //         rowHeight: 5,
  //       },
  //     },
  //   ],
  // },

  // Auto-detects kb.config.json section for useConfig()
  // maps to profiles[].products.release in kb.config.json
  configSection: 'release',
  settings: {
    schema: {
      type: 'object',
      properties: {
        repository: { type: 'string', minLength: 1 },
        branding: {
          type: 'object',
          properties: {
            productName: { type: 'string' },
            toolName: { type: 'string' },
            toolUrl: { type: 'string' },
            licenseLine: { type: 'string' },
          },
          additionalProperties: false,
        },
        controlPlane: {
          type: 'object',
          properties: {
            repository: { type: 'string' },
            platformPackage: { type: 'string' },
            workflowFiles: { type: 'array', items: { type: 'string' } },
            candidateWorkflow: { type: 'string' },
            promoteWorkflow: { type: 'string' },
            smokeWorkflow: { type: 'string' },
          },
          additionalProperties: false,
        },
        reliability: {
          type: 'object',
          properties: {
            repository: { type: 'string' },
            workflowMappings: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  workflow: { type: 'string', minLength: 1 },
                  operation: {
                    type: 'string',
                    enum: ['plan', 'build', 'verify', 'stage', 'publish', 'promote', 'smoke', 'rollback', 'train', 'unknown'],
                  },
                  track: {
                    type: 'string',
                    enum: ['npm', 'images', 'binaries', 'native', 'marketplace', 'platform', 'other'],
                  },
                  channel: {
                    type: 'string',
                    enum: ['stable', 'canary', 'rc', 'candidate', 'unknown'],
                  },
                },
                required: ['workflow', 'operation', 'track'],
                additionalProperties: false,
              },
            },
            minSampleSize: { type: 'integer', minimum: 1 },
            staleAfterHours: { type: 'integer', minimum: 1 },
            maxSyncRuns: { type: 'integer', minimum: 1 },
            maxJobDetailFetches: { type: 'integer', minimum: 0 },
            cfrScope: { type: 'string', enum: ['production', 'all'] },
            eligibleRerunJobs: { type: 'array', items: { type: 'string' } },
          },
          additionalProperties: false,
        },
        targets: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', minLength: 1 },
              kind: { type: 'string', enum: ['platform', 'plugin', 'adapter', 'image', 'native'] },
              package: { type: 'string' },
              registry: { type: 'string' },
              configPath: { type: 'string' },
              description: { type: 'string' },
            },
            required: ['id', 'kind'],
            additionalProperties: false,
          },
        },
        registry: { type: 'string', minLength: 1 },
        strategy: { type: 'string', enum: ['semver'] },
        bump: { type: 'string', enum: ['patch', 'minor', 'major', 'auto', 'none'] },
        channel: { type: 'string', enum: ['stable', 'canary'] },
        versioningStrategy: { type: 'string', enum: ['lockstep', 'independent', 'adaptive'] },
        strict: { type: 'boolean' },
        verify: { type: 'array', items: { type: 'string' } },
        checks: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', minLength: 1 },
              name: { type: 'string' },
              command: { type: 'string' },
              args: { type: 'array', items: { type: 'string' } },
              parser: { type: 'string', enum: ['json', 'exitcode'] },
              timeoutMs: { type: 'integer', minimum: 1 },
              optional: { type: 'boolean' },
              blocking: { type: 'boolean' },
              dependsOn: { type: 'array', items: { type: 'string' } },
              runIn: { type: 'string', enum: ['repoRoot', 'scopePath', 'perPackage'] },
              skipPackages: { type: 'array', items: { type: 'string' } },
              builtin: { type: 'string', enum: ['pack-static', 'pack-install'] },
              packInstall: {
                type: 'object',
                properties: {
                  isolatedPackages: { type: 'array', items: { type: 'string' } },
                  isolateChanged: { type: 'boolean' },
                  maxIsolatedChanged: { type: 'integer', minimum: 0 },
                  appPackages: { type: 'array', items: { type: 'string' } },
                  detectApps: { type: 'boolean' },
                  importTimeoutMs: { type: 'integer', minimum: 1 },
                  isolatedConcurrency: { type: 'integer', minimum: 1 },
                  maxBisectInstalls: { type: 'integer', minimum: 0 },
                },
                additionalProperties: false,
              },
              undeclaredImportAllowlist: { type: 'array', items: { type: 'string' } },
              disabled: { type: 'boolean' },
            },
            required: ['id'],
            additionalProperties: false,
          },
        },
        publish: {
          type: 'object',
          properties: {
            npm: { type: 'boolean' },
            github: { type: 'boolean' },
            access: { type: 'string', enum: ['public', 'restricted'] },
            packageManager: { type: 'string', enum: ['pnpm', 'npm', 'yarn'] },
            canaryTag: { type: 'string', minLength: 1 },
            stableTag: { type: 'string', minLength: 1 },
            npmRegistry: { type: 'string', minLength: 1 },
            verifyRegistryTimeoutMs: { type: 'integer', minimum: 1 },
          },
          additionalProperties: false,
        },
        workspace: {
          type: 'object',
          properties: {
            type: { type: 'string', enum: ['pnpm', 'npm', 'yarn'] },
            root: { type: 'string', minLength: 1 },
          },
          additionalProperties: false,
        },
        build: {
          type: 'object',
          properties: {
            script: { type: 'string', minLength: 1 },
          },
          additionalProperties: false,
        },
        packages: {
          type: 'object',
          properties: {
            paths: { type: 'array', items: { type: 'string' } },
            include: { type: 'array', items: { type: 'string' } },
            exclude: { type: 'array', items: { type: 'string' } },
          },
          additionalProperties: false,
        },
        scopes: {
          type: 'object',
          additionalProperties: {
            type: 'object',
            properties: {
              packages: {
                type: 'object',
                properties: {
                  paths: { type: 'array', items: { type: 'string' } },
                  include: { type: 'array', items: { type: 'string' } },
                  exclude: { type: 'array', items: { type: 'string' } },
                },
                additionalProperties: false,
              },
              checks: { type: 'array', items: { type: 'object', additionalProperties: true } },
              versioningStrategy: { type: 'string', enum: ['lockstep', 'independent', 'adaptive'] },
            },
            additionalProperties: false,
          },
        },
        flows: {
          type: 'object',
          additionalProperties: {
            type: 'object',
            properties: {
              packages: {
                type: 'object',
                properties: {
                  paths: { type: 'array', items: { type: 'string' } },
                  include: { type: 'array', items: { type: 'string' } },
                  exclude: { type: 'array', items: { type: 'string' } },
                },
                additionalProperties: false,
              },
              versioningStrategy: { type: 'string', enum: ['lockstep', 'independent', 'adaptive'] },
              platformRequires: { type: 'array', items: { type: 'string', minLength: 1 } },
              platformMembers: { type: 'array', items: { type: 'string', minLength: 1 } },
              checks: { type: 'array', items: { type: 'object', additionalProperties: true } },
              tagPattern: { type: 'string', minLength: 1 },
              build: {
                type: 'object',
                properties: {
                  script: { type: 'string', minLength: 1 },
                },
                additionalProperties: false,
              },
              deliveryTargets: {
                type: 'object',
                additionalProperties: {
                  type: 'object',
                  properties: {
                    registry: { type: 'string', minLength: 1 },
                    kind: { type: 'string', enum: ['test', 'public'] },
                  },
                  required: ['registry', 'kind'],
                  additionalProperties: false,
                },
              },
            },
            additionalProperties: false,
          },
        },
        rollback: {
          type: 'object',
          properties: {
            enabled: { type: 'boolean' },
            maxHistory: { type: 'integer', minimum: 0 },
          },
          additionalProperties: false,
        },
        output: {
          type: 'object',
          properties: {
            json: { type: 'boolean' },
            md: { type: 'boolean' },
            text: { type: 'boolean' },
          },
          additionalProperties: false,
        },
        changelog: {
          type: 'object',
          properties: {
            enabled: { type: 'boolean' },
            outputPath: { type: 'string', minLength: 1 },
            includeTypes: { type: 'array', items: { type: 'string' } },
            excludeTypes: { type: 'array', items: { type: 'string' } },
            ignoreAuthors: { type: 'array', items: { type: 'string' } },
            scopeMap: { type: 'object', additionalProperties: { type: 'string' } },
            groups: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  title: { type: 'string', minLength: 1 },
                  emoji: { type: 'string' },
                  scopes: { type: 'array', items: { type: 'string' } },
                },
                required: ['title', 'scopes'],
                additionalProperties: false,
              },
            },
            collapseMerges: { type: 'boolean' },
            collapseReverts: { type: 'boolean' },
            preferMergeSummary: { type: 'boolean' },
            bumpStrategy: { type: 'string', enum: ['independent', 'ripple', 'lockstep'] },
            workspace: { type: 'boolean' },
            perPackage: { type: 'boolean' },
            format: { type: 'string', enum: ['json', 'md', 'both'] },
            level: { type: 'string', enum: ['compact', 'standard', 'detailed'] },
            template: { type: ['string', 'null'] },
            locale: { type: 'string', enum: ['en', 'ru'] },
            cache: { type: 'boolean' },
            requireAudit: { type: 'boolean' },
            requireSignedTags: { type: 'boolean' },
            redactPatterns: { type: 'array', items: { type: 'string' } },
            maxBodyLength: { type: 'integer', minimum: 1 },
            stabilityGuards: {
              type: 'object',
              properties: {
                experimental: {
                  type: 'object',
                  properties: { allowMajor: { type: 'boolean' } },
                  additionalProperties: false,
                },
              },
              additionalProperties: false,
            },
            ignoreSubmodules: { type: 'boolean' },
            metadata: { type: 'object', additionalProperties: true },
          },
          additionalProperties: false,
        },
        git: {
          type: 'object',
          properties: {
            provider: { type: 'string', enum: ['auto', 'github', 'gitlab', 'generic'] },
            baseUrl: { type: ['string', 'null'] },
            autoUnshallow: { type: 'boolean' },
            requireSignedTags: { type: 'boolean' },
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
  },

  capabilities: ['fs:read', 'fs:write'],

  // V3: Manifest-first permissions using composable presets
  permissions: pluginPermissions,

  // Workflow templates — composed from atomic release CLI commands
  // Registered in workflow engine and runnable via `kb workflow run plugin:@kb-labs/release/<id>`
  workflows: {
    handlers: [],
    templates: [
      {
        id: 'full-release',
        path: './dist/workflows/templates/full-release.yaml',
        describe: 'Full release cycle: plan → checks → build → pack → approve → publish → git',
        tags: ['release', 'full'],
      },
      {
        id: 'hotfix',
        path: './dist/workflows/templates/hotfix.yaml',
        describe: 'Quick hotfix: plan → approve → publish → git (patch bump, no checks)',
        tags: ['release', 'hotfix'],
      },
      {
        id: 'dry-run',
        path: './dist/workflows/templates/dry-run.yaml',
        describe: 'Preview release: plan, checks, pack, changelog — no publish or git ops',
        tags: ['release', 'dry-run'],
      },
    ],
  },

  // Artifacts
  artifacts: [
    {
      id: 'release.plan.json',
      pathTemplate: '.kb/release/plan.json',
      description: 'Serialized release plan generated by `kb release plan`.',
    },
    {
      id: 'release.report.json',
      pathTemplate: '.kb/release/report.json',
      description: 'Execution report emitted by `kb release run`.',
    },
    {
      id: 'release.changelog.md',
      pathTemplate: '.kb/release/changelog.md',
      description: 'Workspace changelog output produced during release.',
    },
  ],

  exports: {
    events: [
      {
        type: 'release.promoted',
        version: 1,
        granularity: 'primary',
        titleKey: 'events.promoted.title',
        descriptionKey: 'events.promoted.description',
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['trainId', 'version', 'channel', 'previousVersion', 'commitSha'],
          properties: {
            trainId: { type: 'string', minLength: 1 },
            version: { type: 'string', minLength: 1 },
            channel: { type: 'string', enum: ['stable', 'canary'] },
            previousVersion: { type: 'string', minLength: 1 },
            commitSha: { type: 'string', minLength: 7 },
          },
        },
        sample: {
          trainId: 'train-2026-12-28-stable',
          version: '2.124.0',
          channel: 'stable',
          previousVersion: '2.123.0',
          commitSha: '2fcef84fb4c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5',
        },
        sampleVariants: {
          stable: {
            labelKey: 'events.promoted.variants.stable',
            data: {
              trainId: 'train-2026-12-28-stable',
              version: '2.124.0',
              channel: 'stable',
              previousVersion: '2.123.0',
              commitSha: '2fcef84fb4c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5',
            },
          },
          canary: {
            labelKey: 'events.promoted.variants.canary',
            data: {
              trainId: 'train-2026-12-28-canary',
              version: '2.124.0-canary.42',
              channel: 'canary',
              previousVersion: '2.124.0-canary.41',
              commitSha: 'bf353f2339a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4',
            },
          },
        },
        correlationKey: '/trainId',
        idempotencyFields: ['/trainId', '/channel', '/version'],
      },
      {
        type: 'release.rolled_back',
        version: 1,
        granularity: 'primary',
        titleKey: 'events.rolledBack.title',
        descriptionKey: 'events.rolledBack.description',
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['trainId', 'receiptId', 'channel', 'fromVersion', 'toVersion', 'reason'],
          properties: {
            trainId: { type: 'string', minLength: 1 },
            receiptId: { type: 'string', minLength: 1 },
            channel: { type: 'string', enum: ['stable', 'canary'] },
            fromVersion: { type: 'string', minLength: 1 },
            toVersion: { type: 'string', minLength: 1 },
            reason: { type: 'string', minLength: 1 },
          },
        },
        sample: {
          trainId: 'train-2026-12-28-stable',
          receiptId: 'rb-a1b2c3d4e5f6',
          channel: 'stable',
          fromVersion: '2.124.0',
          toVersion: '2.123.0',
          reason: 'Post-promotion smoke regression',
        },
        correlationKey: '/trainId',
        idempotencyFields: ['/receiptId'],
      },
      {
        type: 'release.published',
        version: 1,
        granularity: 'detail',
        titleKey: 'events.published.title',
        descriptionKey: 'events.published.description',
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['releaseId', 'package', 'version', 'channel', 'commitSha', 'registry'],
          properties: {
            releaseId: { type: 'string', minLength: 1 },
            package: { type: 'string', minLength: 1 },
            version: { type: 'string', minLength: 1 },
            channel: { type: 'string', enum: ['stable', 'canary'] },
            commitSha: { type: 'string', minLength: 7 },
            registry: { type: 'string', minLength: 1 },
          },
        },
        sample: {
          releaseId: 'rel-2026-12-28-001',
          package: '@kb-labs/sdk',
          version: '2.124.0',
          channel: 'stable',
          commitSha: '2fcef84fb4c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5',
          registry: 'https://registry.npmjs.org',
        },
        correlationKey: '/releaseId',
        idempotencyFields: ['/releaseId', '/package', '/version', '/registry'],
      },
    ],
  },
};
