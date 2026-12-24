import {
  GET,
  POST,
  combinePermissions,
  kbPlatformPreset,
  type ManifestV3,
} from '@kb-labs/sdk';
import { COLLECTIONS, FINOPS_BASE_PATH, FINOPS_ROUTES } from './contracts/index.js';
import { cronDecl as syncCron } from './jobs/sync.js';

const JSON_FLAG = { name: 'json', type: 'boolean', description: 'Emit compact JSON output' } as const;

const permissions = combinePermissions()
  .with(kbPlatformPreset)
  .withEnv(['KB_FINOPS_*', 'GITHUB_TOKEN', 'GH_TOKEN'])
  .withNetwork({ fetch: ['https://api.github.com/*'] })
  .withPlatform({
    database: {
      document: {
        collections: [
          COLLECTIONS.paymentRecords,
          COLLECTIONS.ciSnapshots,
          COLLECTIONS.anomalies,
        ],
      },
    },
    notifier: { emit: true },
    activity: { publish: true },
  })
  .withQuotas({ timeoutMs: 60_000, memoryMb: 256 })
  .build();

export const manifest = {
  schema: 'kb.plugin/3' as const,
  id: '@kb-labs/finops',
  version: '0.1.0',
  configSection: 'finops',
  display: {
    name: 'FinOps',
    description:
      'Track recurring infrastructure renewals, payment history, and GitHub Actions cost hotspots.',
    tags: ['finops', 'cost', 'billing', 'renewals', 'github-actions', 'ci'],
  },
  i18n: {
    locales: ['en', 'ru'],
  },
  platform: {
    requires: ['documentDatabase'],
  },
  permissions,
  cli: {
    groupMeta: [
      { path: 'finops', describe: 'Infrastructure renewals, payment ledger, and GitHub Actions cost hotspots' },
    ],
    commands: [
      {
        path: 'finops status',
        category: 'FinOps',
        operationType: 'read' as const,
        describe: 'Compact triage summary of monthly burn, upcoming renewals, CI minutes, and anomalies',
        handler: './cli/commands/status.js#default',
        flags: [JSON_FLAG],
        examples: ['kb finops status --json'],
      },
      {
        path: 'finops due list',
        category: 'FinOps',
        operationType: 'read' as const,
        describe: 'List upcoming and overdue infrastructure renewals sorted by next due date',
        handler: './cli/commands/due.js#default',
        flags: [
          { name: 'days', type: 'number', description: 'Show only enabled items due within N days' },
          JSON_FLAG,
        ],
        examples: ['kb finops due list --json', 'kb finops due list --days 30 --json'],
      },
      {
        path: 'finops paid add',
        category: 'FinOps',
        operationType: 'mutate' as const,
        describe: 'Record a payment for a renewal item and advance its effective next due date',
        handler: './cli/commands/paid.js#default',
        flags: [
          { name: 'id', type: 'string', description: 'Configured renewal item ID', required: true },
          { name: 'amount', type: 'number', description: 'Override paid amount (defaults to configured amount)' },
          { name: 'note', type: 'string', description: 'Optional note or invoice reference' },
          JSON_FLAG,
        ],
        examples: ['kb finops paid add --id prod-vps --json'],
      },
      {
        path: 'finops ci show',
        category: 'FinOps',
        operationType: 'read' as const,
        describe: 'Show GitHub Actions billable minutes, failure waste, macOS 10x share, cache usage, and top jobs',
        handler: './cli/commands/ci.js#default',
        flags: [JSON_FLAG],
        examples: ['kb finops ci show --json'],
      },
      {
        path: 'finops anomalies list',
        category: 'FinOps',
        operationType: 'read' as const,
        describe: 'List active renewal, budget, and GitHub Actions anomalies with evidence and nextTools',
        handler: './cli/commands/anomalies.js#default',
        flags: [JSON_FLAG],
        examples: ['kb finops anomalies list --json'],
      },
      {
        path: 'finops update',
        category: 'FinOps',
        operationType: 'mutate' as const,
        describe: 'Collect fresh GitHub Actions telemetry snapshots and recompute anomalies',
        handler: './cli/commands/sync.js#default',
        flags: [JSON_FLAG],
        examples: ['kb finops update --json'],
      },
    ],
  },
  rest: {
    basePath: FINOPS_BASE_PATH,
    routes: [
      GET(FINOPS_ROUTES.overview, './rest/handlers/overview-handler.js#default', { description: 'Overview data for FinOps Studio dashboard' }),
      GET(FINOPS_ROUTES.renewals, './rest/handlers/renewals-handler.js#default', { description: 'List renewals summary and recent payment history' }),
      POST(FINOPS_ROUTES.markPaid, './rest/handlers/mark-paid-handler.js#default', { description: 'Record payment for a renewal item' }),
      GET(FINOPS_ROUTES.ci, './rest/handlers/ci-handler.js#default', { description: 'GitHub Actions cost and waste report' }),
      GET(FINOPS_ROUTES.anomalies, './rest/handlers/anomalies-handler.js#default', { description: 'Active FinOps anomalies' }),
      GET(FINOPS_ROUTES.attention, './rest/handlers/attention-handler.js#default', { description: 'Active FinOps attention summary for Studio nav' }),
      POST(FINOPS_ROUTES.sync, './rest/handlers/sync-handler.js#default', { description: 'Trigger an immediate FinOps sync' }),
    ],
  },
  cron: {
    schedules: [syncCron],
  },
  jobs: {
    handlers: [
      {
        id: 'finops-sync',
        describe: 'Collects GitHub Actions cost snapshots and evaluates FinOps anomalies every 2 hours',
        handler: './jobs/sync.js#default',
      },
    ],
  },
  studio: {
    version: 2 as const,
    remoteName: 'finopsPlugin',
    panel: { entry: './NavigationPanel', attentionEntry: './Attention' },
    pages: [
      { id: 'finops.overview', title: 'Overview', icon: 'DashboardOutlined', route: '/p/finops/overview', entry: './OverviewPage', order: 1 },
      { id: 'finops.renewals', title: 'Renewals', icon: 'CalendarOutlined', route: '/p/finops/renewals', entry: './RenewalsPage', order: 2 },
      { id: 'finops.ci', title: 'CI & Actions', icon: 'BarChartOutlined', route: '/p/finops/ci', entry: './CiCostPage', order: 3 },
    ],
    menus: [
      { id: 'finops', label: 'FinOps', icon: 'DollarOutlined', target: 'finops.overview', order: 55 },
      { id: 'finops.overview', label: 'Overview', parentId: 'finops', target: 'finops.overview', order: 1 },
      { id: 'finops.renewals', label: 'Renewals', parentId: 'finops', target: 'finops.renewals', order: 2 },
      { id: 'finops.ci', label: 'CI & Actions', parentId: 'finops', target: 'finops.ci', order: 3 },
    ],
  },
} satisfies ManifestV3;
