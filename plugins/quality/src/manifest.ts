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
  auditShowFlags,
  briefShowFlags,
  debtListFlags,
  diffFlags,
  overviewShowFlags,
  ratchetRequestFlags,
  ratchetSyncFlags,
  ratchetUpdateFlags,
} from './cli/commands/flags.js';
import {
  DEFAULT_QUALITY_PLUGIN_SETTINGS,
  QUALITY_ACTIVITY_REF_KIND,
  QUALITY_BASE_PATH,
  QUALITY_CACHE_PREFIX,
  QUALITY_EXCEPTION_REQUESTS_COLLECTION,
  QUALITY_HISTORY_COLLECTION,
  QUALITY_RATCHETS_COLLECTION,
  QUALITY_RBAC_PERMISSIONS,
  QUALITY_ROUTES,
  QUALITY_SCAN_LIMITS,
  QUALITY_SETTINGS_COLLECTION,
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
        collections: [
          QUALITY_HISTORY_COLLECTION,
          QUALITY_EXCEPTION_REQUESTS_COLLECTION,
          QUALITY_RATCHETS_COLLECTION,
          QUALITY_SETTINGS_COLLECTION,
        ],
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
  platform: {
    ...readPermissions.platform,
    activity: {
      read: { sources: ['@kb-labs/quality'] },
      publish: true,
      update: true,
    },
  },
};

const lineBudgetJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['warn', 'error'],
  properties: {
    warn: { type: 'integer', minimum: 1 },
    error: { type: 'integer', minimum: 1 },
  },
} as const;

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
        schema: {
          type: 'string',
          description: 'Optional policy schema marker.',
        },
        budgets: {
          type: 'object',
          additionalProperties: false,
          properties: {
            prodFileLines: lineBudgetJsonSchema,
            testFileLines: lineBudgetJsonSchema,
            maxNestingWarn: { type: 'integer', minimum: 1 },
          },
        },
        classification: {
          type: 'object',
          additionalProperties: false,
          properties: {
            testGlobs: { type: 'array', items: { type: 'string' } },
            ignoreGlobs: { type: 'array', items: { type: 'string' } },
          },
        },
        zones: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'label', 'globs'],
            properties: {
              id: { type: 'string', minLength: 1 },
              label: { type: 'string', minLength: 1 },
              globs: { type: 'array', minItems: 1, items: { type: 'string' } },
              layer: { type: 'integer' },
              allowOnly: { type: 'array', items: { type: 'string' } },
              forbid: { type: 'array', items: { type: 'string' } },
              isolateSiblings: { type: 'boolean' },
              forbidNodeBuiltins: { type: 'boolean' },
            },
          },
        },
        diffGuards: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'title', 'glob', 'pattern', 'hint'],
            properties: {
              id: { type: 'string', minLength: 1 },
              title: { type: 'string', minLength: 1 },
              rationale: { type: 'string' },
              glob: { type: 'string', minLength: 1 },
              pattern: { type: 'string', minLength: 1 },
              isRegex: { type: 'boolean' },
              hint: { type: 'string', minLength: 1 },
              enabled: { type: 'boolean' },
            },
          },
        },
        ratchets: {
          type: 'object',
          additionalProperties: {
            type: 'object',
            additionalProperties: false,
            required: ['initialTotal', 'ceilingTotal', 'lockedAt'],
            properties: {
              granularity: { type: 'string', enum: ['scoped', 'total'] },
              initialTotal: { type: 'integer', minimum: 0 },
              ceilingTotal: { type: 'integer', minimum: 0 },
              lockedAt: { type: 'string' },
              reason: { type: 'string' },
              thresholdSnapshot: { type: 'integer', minimum: 1 },
              entries: {
                type: 'object',
                additionalProperties: { type: 'integer', minimum: 0 },
              },
            },
          },
        },
        externalRatchets: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'title', 'path', 'adapter'],
            properties: {
              id: { type: 'string', minLength: 1 },
              title: { type: 'string', minLength: 1 },
              rationale: { type: 'string' },
              domain: {
                type: 'string',
                enum: ['architecture', 'modularity', 'conventions', 'hygiene'],
              },
              path: { type: 'string', minLength: 1 },
              adapter: {
                type: 'string',
                enum: ['metric-map', 'array-map', 'array-field'],
              },
              field: { type: 'string' },
              initialTotal: { type: 'integer', minimum: 0 },
              optional: { type: 'boolean' },
            },
          },
        },
        agentGuardrails: {
          type: 'object',
          additionalProperties: false,
          properties: {
            blockOversizedGrowth: { type: 'boolean' },
            maxOversizedGrowthLines: { type: 'integer', minimum: 0 },
            enforceDiffGuards: { type: 'boolean' },
            enforceRatchets: { type: 'boolean' },
          },
        },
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
      ...DEFAULT_QUALITY_PLUGIN_SETTINGS,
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
        title: 'Manage quality engineering settings and freeze ceilings',
        description:
          'Allows modifying kb.config.jsonc (plugins.quality) budgets, zones, diff guards, and freezing or raising debt ceilings.',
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
        path: 'quality audit',
        describe: 'Meta-audit of repository checks, uncovered surfaces, zone drift, and CI semantics.',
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
        describe: 'Shrink-only debt ceiling governance.',
      },
    ],
    commands: [
      {
        path: 'quality audit show',
        category: 'Governance',
        operationType: 'read',
        workspace: 'read',
        describe:
          'Run kb-devkit meta-audit across dead checks, uncovered surfaces, zone drift, and CI semantics',
        handler: './cli/commands/audit-show.js#default',
        flags: defineCommandFlags(auditShowFlags),
        examples: [
          'kb quality audit show --json',
          'kb quality audit show --only zone-drift --severity error --json',
        ],
        permissions: readPermissions,
      },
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
        workspace: 'read',
        requiredPermissions: [QUALITY_RBAC_PERMISSIONS.RATCHET_TIGHTEN],
        describe: 'Freeze, tighten, or lock strict a scoped debt ceiling in project governance storage',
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
        workspace: 'read',
        requiredPermissions: [QUALITY_RBAC_PERMISSIONS.RATCHET_TIGHTEN],
        describe:
          'Reconcile answered operator decisions from Studio Activity Inbox into project debt ceilings',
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
        path: QUALITY_ROUTES.AUDIT,
        workspace: 'read',
        description: 'Pass-through kb-devkit meta-audit of checks, uncovered surfaces, zone drift, and CI semantics.',
        handler: './rest/handlers/audit-handler.js#default',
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
        description: 'Read effective kb.config.jsonc (plugins.quality) settings, active debt ceilings, and provider availability.',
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
        workspace: 'read',
        permissions: writePolicyPermissions,
        requiredPermissions: [QUALITY_RBAC_PERMISSIONS.MANAGE],
        description: 'Apply updated quality settings state, optional debt-ceiling transition, and snapshot cache invalidation.',
        handler: './rest/handlers/settings-put-handler.js#default',
      },
      {
        method: 'POST',
        path: QUALITY_ROUTES.RATCHETS,
        workspace: 'read',
        permissions: writePolicyPermissions,
        requiredPermissions: [QUALITY_RBAC_PERMISSIONS.RATCHET_TIGHTEN],
        description: 'Freeze, tighten, or lock strict a standard debt ceiling in project governance storage.',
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
        workspace: 'read',
        permissions: writePolicyPermissions,
        requiredPermissions: [QUALITY_RBAC_PERMISSIONS.RATCHET_TIGHTEN],
        description: 'Reconcile answered operator decisions from Studio Activity Inbox into project debt ceilings.',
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
        queryKeys: ['tab', 'window', 'view', 'zone', 'filter', 'file', 'standard', 'rule', 'q'],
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
