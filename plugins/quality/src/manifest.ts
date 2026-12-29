/**
 * Quality Plugin Manifest V3
 */

import {
  combinePermissions,
  defineCommandFlags,
  kbPlatformPreset,
  type ManifestV3,
  type PermissionSpec,
} from '@kb-labs/sdk';
import {
  briefShowFlags,
  debtListFlags,
  diffFlags,
  overviewShowFlags,
  ratchetRequestFlags,
  ratchetSyncFlags,
  ratchetUpdateFlags,
} from './cli/commands/flags.js';
import {
  DEFAULT_QUALITY_RUNTIME_SETTINGS,
  QUALITY_ACTIVITY_REF_KIND,
  QUALITY_BASE_PATH,
  QUALITY_CACHE_PREFIX,
  QUALITY_EXCEPTION_REQUESTS_COLLECTION,
  QUALITY_HISTORY_COLLECTION,
  QUALITY_POLICY_PATH,
  QUALITY_RBAC_PERMISSIONS,
  QUALITY_ROUTES,
  QUALITY_SCAN_LIMITS,
} from './contracts/index.js';

const baseReadPermissions = combinePermissions()
  .with(kbPlatformPreset)
  .withFs({ mode: 'read', allow: ['**'] })
  .withShell({
    allow: [
      'git',
      'kb-devkit',
      './tools/kb-devkit/kb-devkit',
      'knip',
      './node_modules/.bin/knip',
    ],
  })
  .withPlatform({
    cache: [QUALITY_CACHE_PREFIX],
    database: {
      document: {
        collections: [QUALITY_HISTORY_COLLECTION, QUALITY_EXCEPTION_REQUESTS_COLLECTION],
      },
      kv: {},
    },
    analytics: true,
  })
  .withQuotas({
    timeoutMs: 120_000,
    memoryMb: 1024,
  })
  .build();

export const readPermissions: PermissionSpec = {
  ...baseReadPermissions,
  quotas: {
    ...baseReadPermissions.quotas,
    maxOutputBytes: QUALITY_SCAN_LIMITS.GIT_SHELL_MAX_OUTPUT_BYTES,
  },
};

export const writePolicyPermissions: PermissionSpec = {
  ...readPermissions,
  fs: {
    read: readPermissions.fs?.read ?? ['**'],
    write: ['.kb', QUALITY_POLICY_PATH],
  },
  platform: {
    ...readPermissions.platform,
    activity: {
      read: { sources: ['@kb-labs/quality'] },
      publish: true,
      update: true,
    },
  },
};

export const manifest: ManifestV3 = {
  schema: 'kb.plugin/3',
  id: '@kb-labs/quality',
  version: '2.0.0',
  configSection: 'quality',

  display: {
    name: 'Quality',
    description:
      'Polyglot codebase telemetry, architectural boundaries, hotspots, shrink-only debt ceilings, and Studio governance',
    tags: ['quality', 'architecture', 'hotspots', 'ratchets', 'governance'],
  },

  i18n: {
    locales: ['en', 'ru'],
  },

  activityReferences: [
    {
      kind: QUALITY_ACTIVITY_REF_KIND,
      permission: 'plugin:@kb-labs/quality:access',
      route: QUALITY_ROUTES.REFERENCE_STANDARD,
      href: '/p/quality?tab=standards&standard={id}',
    },
  ],

  settings: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        devkitPath: {
          type: 'string',
          description: 'Optional binary path override for kb-devkit.',
        },
        knipMode: {
          type: 'string',
          enum: ['cached', 'manual', 'disabled'],
          default: 'cached',
          description: 'Controls Knip dead-code scan scheduling.',
        },
        defaultWindow: {
          type: 'string',
          enum: ['7d', '30d', '90d'],
          default: '30d',
          description: 'Default lookback window for Git churn and trend lines.',
        },
      },
    },
    defaults: {
      ...DEFAULT_QUALITY_RUNTIME_SETTINGS,
    },
    userOverridable: ['defaultWindow'],
  },

  rbac: {
    permissions: [
      {
        id: QUALITY_RBAC_PERMISSIONS.RATCHET_TIGHTEN,
        title: 'Tighten debt ceilings and refresh quality providers',
        description:
          'Allows tightening shrink-only debt ceilings downward and triggering devkit or knip scan refreshes.',
        defaultGrant: 'developer',
      },
      {
        id: QUALITY_RBAC_PERMISSIONS.MANAGE,
        title: 'Manage quality engineering policy and freeze ceilings',
        description:
          'Allows modifying .kb/quality.json budgets, zones, diff guards, and freezing or raising debt ceilings.',
        defaultGrant: 'admin',
      },
    ],
  },

  platform: {
    requires: ['cache', 'documentDatabase'],
    optional: ['kvStore', 'analytics', 'logger'],
  },

  cli: {
    groupMeta: [
      {
        path: 'quality',
        describe: 'Engineering standards, codebase anatomy, hotspots, and debt ceilings.',
      },
      {
        path: 'quality brief',
        describe: 'Pre-edit agent file budget headroom and zone import guidance.',
      },
      {
        path: 'quality debt',
        describe: 'Prioritized hotspots, debt-ceiling burn-down targets, and unused code.',
      },
      {
        path: 'quality overview',
        describe: 'Deterministic polyglot codebase anatomy and growth trends.',
      },
      {
        path: 'quality ratchet',
        describe: 'Shrink-only debt ceiling governance in .kb/quality.json.',
      },
    ],
    commands: [
      {
        path: 'quality brief show',
        category: 'Agent',
        operationType: 'read',
        workspace: 'read',
        describe:
          'Return pre-edit file budget headroom, hotspot guidance, and zone import rules for target paths or package',
        handler: './cli/commands/brief-show.js#default',
        flags: defineCommandFlags(briefShowFlags),
        examples: [
          'kb quality brief show --paths plugins/quality/src/manifest.ts --json',
          'kb quality brief show --package @kb-labs/quality --json',
        ],
        permissions: readPermissions,
      },
      {
        path: 'quality diff',
        category: 'Agent',
        operationType: 'read',
        workspace: 'read',
        describe:
          'Verify current branch diff and untracked files against modularity budgets, diff guards, zone boundaries, and scoped debt ceilings',
        handler: './cli/commands/diff.js#default',
        flags: defineCommandFlags(diffFlags),
        examples: ['kb quality diff', 'kb quality diff --staged --json'],
        permissions: readPermissions,
      },
      {
        path: 'quality debt list',
        category: 'Governance',
        operationType: 'read',
        workspace: 'read',
        describe: 'List prioritized hotspots, active debt-ceiling targets, and unused code items',
        handler: './cli/commands/debt-list.js#default',
        flags: defineCommandFlags(debtListFlags),
        examples: [
          'kb quality debt list --kind hotspots --json',
          'kb quality debt list --kind ratchets --json',
        ],
        permissions: readPermissions,
      },
      {
        path: 'quality overview show',
        category: 'Overview',
        operationType: 'read',
        workspace: 'read',
        describe:
          'Show deterministic polyglot codebase anatomy, growth trends, hotspot summary, and debt-ceiling burn-down',
        handler: './cli/commands/overview-show.js#default',
        flags: defineCommandFlags(overviewShowFlags),
        examples: ['kb quality overview show --window 30d --json'],
        permissions: readPermissions,
      },
      {
        path: 'quality ratchet update',
        category: 'Governance',
        operationType: 'mutate',
        workspace: 'write',
        requiredPermissions: [QUALITY_RBAC_PERMISSIONS.RATCHET_TIGHTEN],
        describe: 'Freeze or tighten a scoped debt ceiling in .kb/quality.json',
        handler: './cli/commands/ratchet-update.js#default',
        flags: defineCommandFlags(ratchetUpdateFlags),
        examples: [
          'kb quality ratchet update --action tighten --standard budgets:prod-file-error --json',
          'kb quality ratchet update --action freeze --standard budgets:prod-file-error --json',
        ],
        permissions: writePolicyPermissions,
      },
      {
        path: 'quality ratchet request',
        category: 'Governance',
        operationType: 'mutate',
        workspace: 'read',
        requiredPermissions: [QUALITY_RBAC_PERMISSIONS.RATCHET_TIGHTEN],
        describe:
          'Open an operator-only debt-ceiling exception request in Studio Activity Inbox for human approval',
        handler: './cli/commands/ratchet-request.js#default',
        flags: defineCommandFlags(ratchetRequestFlags),
        examples: [
          'kb quality ratchet request --standard budgets:prod-file-error --reason "Temporary migration adapter" --json',
        ],
        permissions: writePolicyPermissions,
      },
      {
        path: 'quality ratchet sync',
        category: 'Governance',
        operationType: 'mutate',
        workspace: 'write',
        requiredPermissions: [QUALITY_RBAC_PERMISSIONS.RATCHET_TIGHTEN],
        describe:
          'Reconcile answered operator decisions from Studio Activity Inbox into .kb/quality.json',
        handler: './cli/commands/ratchet-sync.js#default',
        flags: defineCommandFlags(ratchetSyncFlags),
        examples: ['kb quality ratchet sync --json'],
        permissions: writePolicyPermissions,
      },
    ],
  },

  rest: {
    basePath: QUALITY_BASE_PATH,
    defaults: {
      timeoutMs: 120_000,
    },
    routes: [
      {
        method: 'GET',
        path: QUALITY_ROUTES.OVERVIEW,
        workspace: 'read',
        description: 'Consolidated Overview payload (verdict, metric band, trends, anatomy, hotspots, ceilings).',
        handler: './rest/handlers/overview-handler.js#default',
      },
      {
        method: 'GET',
        path: QUALITY_ROUTES.ARCHITECTURE,
        workspace: 'read',
        description: 'Topological zone layers, outbound dependency edges, boundary breaches, and cycles.',
        handler: './rest/handlers/architecture-handler.js#default',
      },
      {
        method: 'GET',
        path: QUALITY_ROUTES.HOTSPOTS,
        workspace: 'read',
        description: 'File modularity, Git churn, and indentation nesting hotspots with agent refactoring briefs.',
        handler: './rest/handlers/hotspots-handler.js#default',
      },
      {
        method: 'GET',
        path: QUALITY_ROUTES.STANDARDS,
        workspace: 'read',
        description: 'Engineering standards ledger across builtin, devkit, external baselines, and Knip hygiene.',
        handler: './rest/handlers/standards-handler.js#default',
      },
      {
        method: 'GET',
        path: QUALITY_ROUTES.HISTORY,
        workspace: 'none',
        description: 'Commit-keyed standards and debt-ceiling history from documentDatabase.',
        handler: './rest/handlers/history-handler.js#default',
      },
      {
        method: 'GET',
        path: QUALITY_ROUTES.SETTINGS,
        workspace: 'read',
        description: 'Read effective .kb/quality.json policy, runtime preferences, and provider availability.',
        handler: './rest/handlers/settings-get-handler.js#default',
      },
      {
        method: 'POST',
        path: QUALITY_ROUTES.PROVIDERS_REFRESH,
        workspace: 'read',
        requiredPermissions: [QUALITY_RBAC_PERMISSIONS.RATCHET_TIGHTEN],
        description: 'Trigger a singleflight-guarded provider scan refresh (devkit / knip / all).',
        handler: './rest/handlers/providers-refresh-handler.js#default',
      },
      {
        method: 'POST',
        path: QUALITY_ROUTES.SETTINGS_PREVIEW,
        workspace: 'read',
        requiredPermissions: [QUALITY_RBAC_PERMISSIONS.MANAGE],
        description: 'Dry-run modularity budget changes and recommend freeze, tighten, or lock-strict transitions.',
        handler: './rest/handlers/settings-preview-handler.js#default',
      },
      {
        method: 'PUT',
        path: QUALITY_ROUTES.SETTINGS,
        workspace: 'write',
        permissions: writePolicyPermissions,
        requiredPermissions: [QUALITY_RBAC_PERMISSIONS.MANAGE],
        description: 'Persist updated .kb/quality.json policy and optional debt-ceiling transition.',
        handler: './rest/handlers/settings-put-handler.js#default',
      },
      {
        method: 'POST',
        path: QUALITY_ROUTES.RATCHETS,
        workspace: 'write',
        permissions: writePolicyPermissions,
        requiredPermissions: [QUALITY_RBAC_PERMISSIONS.RATCHET_TIGHTEN],
        description: 'Freeze, tighten, or lock strict a standard debt ceiling in .kb/quality.json.',
        handler: './rest/handlers/ratchets-post-handler.js#default',
      },
      {
        method: 'POST',
        path: QUALITY_ROUTES.RATCHET_REQUESTS,
        workspace: 'read',
        permissions: writePolicyPermissions,
        requiredPermissions: [QUALITY_RBAC_PERMISSIONS.RATCHET_TIGHTEN],
        description: 'Submit an operator-only debt-ceiling exception request into Studio Activity Inbox.',
        handler: './rest/handlers/ratchet-requests-post-handler.js#default',
      },
      {
        method: 'POST',
        path: QUALITY_ROUTES.RATCHET_REQUESTS_SYNC,
        workspace: 'write',
        permissions: writePolicyPermissions,
        requiredPermissions: [QUALITY_RBAC_PERMISSIONS.RATCHET_TIGHTEN],
        description: 'Reconcile answered operator decisions from Studio Activity Inbox into .kb/quality.json.',
        handler: './rest/handlers/ratchet-requests-sync-handler.js#default',
      },
      {
        method: 'GET',
        path: QUALITY_ROUTES.REFERENCE_STANDARD,
        workspace: 'read',
        description: 'Resolve an Activity entity reference for an active engineering standard.',
        handler: './rest/handlers/reference-standard-handler.js#default',
      },
    ],
  },

  studio: {
    version: 2 as const,
    remoteName: 'qualityPlugin',
    navigation: { section: 'delivery' as const },
    settings: {
      pageId: 'quality.overview',
      query: { view: 'settings' },
    },
    pages: [
      {
        id: 'quality.overview',
        title: 'Quality',
        icon: 'CheckCircleOutlined',
        route: '/p/quality',
        entry: './QualityOverview',
        queryKeys: ['tab', 'window', 'view', 'zone', 'filter', 'file', 'standard', 'q'],
        order: 1,
      },
    ],
    menus: [
      {
        id: 'quality',
        label: 'Quality',
        icon: 'CheckCircleOutlined',
        target: 'quality.overview',
        order: 40,
      },
    ],
  },

  permissions: readPermissions,
};
