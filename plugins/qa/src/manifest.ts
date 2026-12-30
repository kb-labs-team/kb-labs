import {
  combinePermissions,
  defineCommandFlags,
  kbPlatformPreset,
} from '@kb-labs/sdk';
import {
  qaBriefShowFlags,
  qaCasesCoverageFlags,
  qaCasesInventoryFlags,
  qaCasesListFlags,
  qaCasesValidateFlags,
  qaCiEvidenceCaptureFlags,
  qaCiEvidenceSyncFlags,
  qaCiOverviewFlags,
  qaE2eFlakyListFlags,
  qaE2eFlakyUpdateFlags,
  qaProposalCreateFlags,
  qaProposalListFlags,
  qaVerifyRunFlags,
} from './cli/commands/flags.js';
import {
  QA_BASE_PATH,
  QA_CACHE_PREFIX,
  QA_COLLECTIONS,
  QA_PLUGIN_ID,
  QA_ROUTES,
  QA_USER_OVERRIDABLE_SETTINGS,
  defaultQAConfig,
  qaSettingsSchema,
} from './contracts/index.js';

const qaCollections = [
  QA_COLLECTIONS.PROPOSALS,
  QA_COLLECTIONS.RUNS,
  QA_COLLECTIONS.FLAKY,
  QA_COLLECTIONS.APPROVALS,
  QA_COLLECTIONS.CI_SLO,
];

const platformServices = {
  cache: [QA_CACHE_PREFIX],
  database: {
    document: {
      collections: qaCollections,
    },
  },
  activity: {
    read: true,
    publish: true,
    update: true,
  },
  analytics: true,
};

const readPermissions = combinePermissions()
  .with(kbPlatformPreset)
  .withFs({
    mode: 'read',
    allow: ['**'],
  })
  .withPlatform(platformServices)
  .withQuotas({
    timeoutMs: 120_000,
    memoryMb: 512,
  })
  .build();

const verifyPermissions = combinePermissions()
  .with(kbPlatformPreset)
  .withFs({
    mode: 'read',
    allow: ['**'],
  })
  .withPlatform(platformServices)
  .withShell({
    allow: ['git'],
  })
  .withQuotas({
    timeoutMs: 120_000,
    memoryMb: 512,
  })
  .build();

const ciIngestPermissions = combinePermissions()
  .with(kbPlatformPreset)
  .withFs({
    mode: 'read',
    allow: ['**'],
  })
  .withFs({
    mode: 'readWrite',
    allow: ['.kb/qa/**'],
  })
  .withPlatform(platformServices)
  .withShell({
    allow: ['git', 'gh'],
  })
  .withQuotas({
    timeoutMs: 300_000,
    memoryMb: 512,
  })
  .build();

export const manifest = {
  schema: 'kb.plugin/3',
  id: QA_PLUGIN_ID,
  version: '2.0.0',

  configSection: 'qa',

  settings: {
    defaults: defaultQAConfig,
    userOverridable: QA_USER_OVERRIDABLE_SETTINGS,
    schema: qaSettingsSchema,
  },

  rbac: {
    permissions: [
      {
        id: 'verify',
        title: 'Run QA product-truth verification',
        defaultGrant: 'developer' as const,
      },
      {
        id: 'propose',
        title: 'Create QA product-case change proposals',
        defaultGrant: 'developer' as const,
      },
      {
        id: 'decide',
        title: 'Accept or defer QA case-change proposals in Studio',
        defaultGrant: 'admin' as const,
      },
      {
        id: 'manage',
        title: 'Manage QA release profiles and verification gates',
        defaultGrant: 'admin' as const,
      },
      {
        id: 'ingest',
        title: 'Import CI dossiers and E2E flaky history',
        defaultGrant: 'none' as const,
      },
    ],
  },

  display: {
    name: 'QA',
    description: 'Product case coverage, unmapped surface discovery, fail-closed verification, and case review',
    tags: ['qa', 'cases', 'coverage', 'journey', 'e2e', 'release'],
  },

  i18n: {
    locales: ['en', 'ru'],
  },

  platform: {
    requires: [],
    optional: ['cache', 'documentDatabase', 'activity', 'analytics', 'logger'],
  },

  activityReferences: [
    {
      kind: 'qa-proposal',
      permission: 'activity:read',
      route: QA_ROUTES.PROPOSAL_DETAIL,
      href: '/p/qa?tab=review&proposal={id}',
    },
    {
      kind: 'qa-case',
      permission: 'activity:read',
      route: QA_ROUTES.CASE_DETAIL,
      href: '/p/qa?tab=cases&case={id}',
    },
    {
      kind: 'qa-ci-slo',
      permission: 'activity:read',
      route: QA_ROUTES.CI_OVERVIEW,
      href: '/p/qa?tab=ci',
    },
  ],

  cli: {
    groupMeta: [
      { path: 'qa', describe: 'Product case truth, verification, and release readiness' },
      { path: 'qa brief', describe: 'Pre-edit product case and surface brief' },
      { path: 'qa verify', describe: 'Fail-closed case and protection verification' },
      { path: 'qa proposal', describe: 'Product case change proposals' },
      { path: 'qa cases', describe: 'Product case catalog and test claim inventory' },
      { path: 'qa coverage', describe: 'Case coverage evaluation from claims and run evidence' },
      { path: 'qa ci', describe: 'CI dossier reliability analysis' },
      { path: 'qa ci evidence', describe: 'Immutable CI dossier capture and sync' },
      { path: 'qa e2e', describe: 'E2E suite health' },
      { path: 'qa e2e flaky', describe: 'Flaky E2E spec tracking across CI runs' },
    ],
    commands: [
      {
        path: 'qa brief show',
        category: 'Verification',
        describe: 'Inspect governing product cases, profile obligations, and unmapped surfaces for target paths',
        examples: [
          'kb qa brief show --paths tools/kb-create --json',
          'kb qa brief show --case S-187 --json',
        ],
        operationType: 'read' as const,
        handler: './cli/commands/qa-brief-show.js#default',
        flags: defineCommandFlags(qaBriefShowFlags.schema),
        permissions: readPermissions,
      },
      {
        path: 'qa verify run',
        category: 'Verification',
        describe: 'Verify case catalog validity, asymmetric protection (base <= current), and release obligations',
        examples: ['kb qa verify run --base HEAD --json'],
        operationType: 'analyze' as const,
        requiredPermissions: ['verify'],
        handler: './cli/commands/qa-verify-run.js#default',
        flags: defineCommandFlags(qaVerifyRunFlags.schema),
        permissions: verifyPermissions,
      },
      {
        path: 'qa proposal list',
        category: 'Review',
        describe: 'List pending and decided product-case review proposals',
        examples: ['kb qa proposal list --status pending --json'],
        operationType: 'read' as const,
        handler: './cli/commands/qa-proposal-list.js#default',
        flags: defineCommandFlags(qaProposalListFlags.schema),
        permissions: readPermissions,
      },
      {
        path: 'qa proposal create',
        category: 'Review',
        describe: 'Create a product-case change proposal for human Studio review',
        examples: ['kb qa proposal create --case S-187 --reason "Split repeat install case" --json'],
        operationType: 'mutate' as const,
        requiredPermissions: ['propose'],
        handler: './cli/commands/qa-proposal-create.js#default',
        flags: defineCommandFlags(qaProposalCreateFlags.schema),
        permissions: readPermissions,
      },
      {
        path: 'qa cases list',
        category: 'Cases',
        describe: 'List the configured product case catalog',
        operationType: 'read' as const,
        handler: './cli/commands/qa-cases-list.js#default',
        flags: defineCommandFlags(qaCasesListFlags.schema),
        permissions: readPermissions,
      },
      {
        path: 'qa cases inventory show',
        category: 'Cases',
        describe: 'Inventory case claims, required Release 1 profiles, and trusted claim ownership',
        examples: ['kb qa cases inventory show --json'],
        operationType: 'analyze' as const,
        handler: './cli/commands/qa-cases-inventory.js#default',
        flags: defineCommandFlags(qaCasesInventoryFlags.schema),
        permissions: readPermissions,
      },
      {
        path: 'qa cases validate',
        category: 'Cases',
        describe: 'Validate product case catalog and test claims',
        operationType: 'analyze' as const,
        handler: './cli/commands/qa-cases-validate.js#default',
        flags: defineCommandFlags(qaCasesValidateFlags.schema),
        permissions: readPermissions,
      },
      {
        path: 'qa coverage show',
        category: 'Cases',
        describe: 'Compute case coverage from test claims and run evidence',
        examples: ['kb qa coverage show --level release --json'],
        operationType: 'analyze' as const,
        handler: './cli/commands/qa-coverage-show.js#default',
        flags: defineCommandFlags(qaCasesCoverageFlags.schema),
        permissions: readPermissions,
      },
      {
        path: 'qa ci evidence create',
        category: 'CI',
        describe: 'Capture a GitHub Actions run dossier',
        operationType: 'mutate' as const,
        requiredPermissions: ['ingest'],
        handler: './cli/commands/qa-ci-evidence-capture.js#default',
        flags: defineCommandFlags(qaCiEvidenceCaptureFlags.schema),
        permissions: ciIngestPermissions,
      },
      {
        path: 'qa ci evidence update',
        category: 'CI',
        describe: 'Download new CI evidence artifacts into the local QA cache',
        operationType: 'mutate' as const,
        requiredPermissions: ['ingest'],
        handler: './cli/commands/qa-ci-evidence-sync.js#default',
        flags: defineCommandFlags(qaCiEvidenceSyncFlags.schema),
        permissions: ciIngestPermissions,
      },
      {
        path: 'qa ci overview show',
        category: 'CI',
        describe: 'Show a compact read-only CI reliability overview',
        operationType: 'read' as const,
        handler: './cli/commands/qa-ci-overview.js#default',
        flags: defineCommandFlags(qaCiOverviewFlags.schema),
        permissions: readPermissions,
      },
      {
        path: 'qa e2e flaky list',
        category: 'Runs',
        describe: 'Inspect flaky E2E specs across CI runs (read-only overview and case drill-down)',
        operationType: 'read' as const,
        handler: './cli/commands/qa-e2e-flaky-list.js#default',
        flags: defineCommandFlags(qaE2eFlakyListFlags.schema),
        permissions: readPermissions,
      },
      {
        path: 'qa e2e flaky update',
        category: 'Runs',
        describe: 'Sync flaky E2E history from CI branch and/or ingest shard flaky reports',
        operationType: 'mutate' as const,
        requiredPermissions: ['ingest'],
        handler: './cli/commands/qa-e2e-flaky-update.js#default',
        flags: defineCommandFlags(qaE2eFlakyUpdateFlags.schema),
        permissions: ciIngestPermissions,
      },
    ],
  },

  rest: {
    basePath: QA_BASE_PATH,
    routes: [
      {
        method: 'GET',
        path: QA_ROUTES.OVERVIEW,
        handler: './rest/handlers/overview-handler.js#default',
        permissions: readPermissions,
      },
      {
        method: 'GET',
        path: QA_ROUTES.CASES,
        handler: './rest/handlers/cases-handler.js#default',
        permissions: readPermissions,
      },
      {
        method: 'GET',
        path: QA_ROUTES.CASE_DETAIL,
        handler: './rest/handlers/case-detail-handler.js#default',
        permissions: readPermissions,
      },
      {
        method: 'GET',
        path: QA_ROUTES.RUNS,
        handler: './rest/handlers/runs-handler.js#default',
        permissions: readPermissions,
      },
      {
        method: 'GET',
        path: QA_ROUTES.PROPOSALS,
        handler: './rest/handlers/proposals-handler.js#default',
        permissions: readPermissions,
      },
      {
        method: 'GET',
        path: QA_ROUTES.PROPOSAL_DETAIL,
        handler: './rest/handlers/proposal-detail-handler.js#default',
        permissions: readPermissions,
      },
      {
        method: 'POST',
        path: QA_ROUTES.PROPOSALS,
        requiredPermissions: ['propose'],
        handler: './rest/handlers/proposal-create-handler.js#default',
        permissions: readPermissions,
      },
      {
        method: 'POST',
        path: QA_ROUTES.PROPOSAL_DECIDE,
        requiredPermissions: ['decide'],
        handler: './rest/handlers/proposal-decide-handler.js#default',
        permissions: readPermissions,
      },
      {
        method: 'GET',
        path: QA_ROUTES.ATTENTION,
        handler: './rest/handlers/attention-handler.js#default',
        permissions: readPermissions,
      },
      {
        method: 'GET',
        path: QA_ROUTES.CI_OVERVIEW,
        handler: './rest/handlers/ci-overview-handler.js#default',
        permissions: readPermissions,
      },
    ],
  },

  studio: {
    version: 2 as const,
    remoteName: 'qaPlugin',
    navigation: { section: 'delivery' as const },
    panel: {
      attentionEntry: './Attention',
    },
    settings: {
      pageId: 'qa.overview',
      query: { view: 'settings' },
    },
    pages: [
      {
        id: 'qa.overview',
        title: 'QA',
        icon: 'ExperimentOutlined',
        route: '/p/qa',
        entry: './QAPage',
        queryKeys: [
          'tab',
          'scope',
          'slice',
          'module',
          'status',
          'q',
          'case',
          'run',
          'proposal',
          'view',
        ],
        order: 1,
      },
    ],
    menus: [
      {
        id: 'qa',
        label: 'QA',
        icon: 'ExperimentOutlined',
        target: 'qa.overview',
        order: 50,
      },
    ],
  },

  permissions: readPermissions,
};

export default manifest;
