import type { PluginContracts } from './types.js';
import { contractsSchemaId, contractsVersion } from './version.js';
import { QUALITY_BASE_PATH, QUALITY_ROUTES } from './routes.js';

export const pluginContractsManifest = {
  schema: contractsSchemaId,
  pluginId: '@kb-labs/quality',
  contractsVersion,
  artifacts: {},
  commands: {
    'quality:audit:show': {
      id: 'quality:audit:show',
      description: 'Run kb-devkit meta-audit across dead checks, uncovered surfaces, zone drift, and CI semantics.',
      examples: [
        'kb quality audit show --json',
        'kb quality audit show --only zone-drift --severity error --json',
      ],
    },
    'quality:brief:show': {
      id: 'quality:brief:show',
      description: 'Return pre-edit file budget headroom, hotspot guidance, and zone import rules for target paths or package.',
      examples: [
        'kb quality brief show --paths plugins/quality/src/manifest.ts --json',
        'kb quality brief show --package @kb-labs/quality --json',
      ],
    },
    'quality:diff': {
      id: 'quality:diff',
      description: 'Verify current branch diff and untracked files against modularity budgets, diff guards, zone boundaries, and scoped debt ceilings.',
      examples: ['kb quality diff', 'kb quality diff --staged --json'],
    },
    'quality:debt:list': {
      id: 'quality:debt:list',
      description: 'List prioritized hotspots, active debt-ceiling targets, and unused code items.',
      examples: ['kb quality debt list --kind hotspots --json', 'kb quality debt list --kind ratchets --json'],
    },
    'quality:overview:show': {
      id: 'quality:overview:show',
      description: 'Show deterministic polyglot codebase anatomy, growth trends, hotspot summary, and debt-ceiling burn-down.',
      examples: ['kb quality overview show --window 30d --json'],
    },
    'quality:ratchet:update': {
      id: 'quality:ratchet:update',
      description: 'Freeze, tighten, or lock strict a scoped debt ceiling in project governance storage.',
      examples: [
        'kb quality ratchet update --action tighten --standard budgets:prod-file-error --json',
        'kb quality ratchet update --action freeze --standard budgets:prod-file-error --json',
      ],
    },
    'quality:ratchet:request': {
      id: 'quality:ratchet:request',
      description: 'Open an operator-only debt-ceiling exception request in Studio Activity Inbox for human decision.',
      examples: [
        'kb quality ratchet request --standard budgets:prod-file-error --reason "Temporary migration adapter" --json',
      ],
    },
    'quality:ratchet:sync': {
      id: 'quality:ratchet:sync',
      description: 'Reconcile accepted operator decisions from Studio Activity Inbox into project debt ceilings.',
      examples: ['kb quality ratchet sync --json'],
    },
  },
  workflows: {},
  api: {
    rest: {
      basePath: QUALITY_BASE_PATH,
      routes: {
        'quality.rest.overview': {
          id: 'quality.rest.overview',
          method: 'GET',
          path: QUALITY_ROUTES.OVERVIEW,
          description: 'Consolidated Overview payload (verdict, metric band, trends, anatomy, top hotspots & debt ceilings).',
        },
        'quality.rest.architecture': {
          id: 'quality.rest.architecture',
          method: 'GET',
          path: QUALITY_ROUTES.ARCHITECTURE,
          description: 'Topological zone layers, outbound dependency edges, boundary breaches, and cycles.',
        },
        'quality.rest.hotspots': {
          id: 'quality.rest.hotspots',
          method: 'GET',
          path: QUALITY_ROUTES.HOTSPOTS,
          description: 'File modularity, Git churn, and indentation nesting hotspots with agent refactoring briefs.',
        },
        'quality.rest.standards': {
          id: 'quality.rest.standards',
          method: 'GET',
          path: QUALITY_ROUTES.STANDARDS,
          description: 'Engineering standards ledger across providers, debt ceilings, and dead-code hygiene.',
        },
        'quality.rest.audit': {
          id: 'quality.rest.audit',
          method: 'GET',
          path: QUALITY_ROUTES.AUDIT,
          description: 'Pass-through kb-devkit meta-audit of checks, uncovered surfaces, zone drift, and CI semantics.',
        },
        'quality.rest.settings.get': {
          id: 'quality.rest.settings.get',
          method: 'GET',
          path: QUALITY_ROUTES.SETTINGS,
          description: 'Read effective kb.config.jsonc (plugins.quality) settings, active debt ceilings, and provider availability.',
        },
        'quality.rest.settings.put': {
          id: 'quality.rest.settings.put',
          method: 'PUT',
          path: QUALITY_ROUTES.SETTINGS,
          description: 'Apply updated quality settings state, optional debt-ceiling transition, and snapshot cache invalidation.',
        },
        'quality.rest.settings.preview': {
          id: 'quality.rest.settings.preview',
          method: 'POST',
          path: QUALITY_ROUTES.SETTINGS_PREVIEW,
          description: 'Dry-run modularity budget changes and recommend freeze/tighten/strict ceiling transition.',
        },
        'quality.rest.ratchets': {
          id: 'quality.rest.ratchets',
          method: 'POST',
          path: QUALITY_ROUTES.RATCHETS,
          description: 'Freeze, tighten, or lock strict a standard debt ceiling in project governance storage.',
        },
        'quality.rest.ratchets.requests.create': {
          id: 'quality.rest.ratchets.requests.create',
          method: 'POST',
          path: QUALITY_ROUTES.RATCHET_REQUESTS,
          description: 'Submit an operator-only debt-ceiling exception request into Studio Activity Inbox.',
        },
        'quality.rest.ratchets.requests.sync': {
          id: 'quality.rest.ratchets.requests.sync',
          method: 'POST',
          path: QUALITY_ROUTES.RATCHET_REQUESTS_SYNC,
          description: 'Reconcile operator decisions from Studio Activity Inbox into project debt ceilings.',
        },
        'quality.rest.references.standard': {
          id: 'quality.rest.references.standard',
          method: 'GET',
          path: QUALITY_ROUTES.REFERENCE_STANDARD,
          description: 'Resolve an Activity entity reference for an active engineering standard.',
        },
        'quality.rest.providers.refresh': {
          id: 'quality.rest.providers.refresh',
          method: 'POST',
          path: QUALITY_ROUTES.PROVIDERS_REFRESH,
          description: 'Trigger a singleflight-guarded provider scan refresh (devkit / knip).',
        },
        'quality.rest.history': {
          id: 'quality.rest.history',
          method: 'GET',
          path: QUALITY_ROUTES.HISTORY,
          description: 'Read commit-keyed standards & debt-ceiling history from documentDatabase.',
        },
      },
    },
  },
} as const satisfies PluginContracts;

export type PluginArtifactIds = keyof typeof pluginContractsManifest.artifacts;
export type PluginCommandIds = keyof typeof pluginContractsManifest.commands;
export type PluginWorkflowIds = keyof typeof pluginContractsManifest.workflows;
export type PluginRouteIds = keyof typeof pluginContractsManifest.api.rest.routes;
