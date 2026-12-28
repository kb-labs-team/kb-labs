import { type ManifestV3, combinePermissions, defineCommandFlags } from '@kb-labs/sdk';
import { reportFlags } from './cli/commands/flags.js';
import { eventsFlags, overviewFlags } from './cli/commands/project-flags.js';

const types = [
  'llm.completion.completed', 'llm.chatWithTools.completed', 'llm.stream.completed',
  'embeddings.embed.completed', 'embeddings.embedBatch.completed',
];
const permissions = combinePermissions()
  .withPlatform({ analyticsRead: { types } })
  .withQuotas({ timeoutMs: 30000, memoryMb: 256 }).build();
const overviewPermissions = combinePermissions()
  .withPlatform({ analyticsRead: { types, projectStats: true } })
  .withQuotas({ timeoutMs: 30000, memoryMb: 256 }).build();
const eventPermissions = combinePermissions()
  .withPlatform({ analyticsRead: { types: [], projectEvents: true, payload: true } })
  .withQuotas({ timeoutMs: 30000, memoryMb: 256 }).build();
const eventSummaryPermissions = combinePermissions()
  .withPlatform({ analyticsRead: { types: [], projectEvents: true } })
  .withQuotas({ timeoutMs: 30000, memoryMb: 256 }).build();

export const manifest = {
  schema: 'kb.plugin/3',
  id: '@kb-labs/analytics',
  version: '0.1.0',
  display: {
    name: 'Analytics',
    description: 'Project analytics and AI spending reports',
    tags: ['analytics', 'llm', 'embeddings', 'usage'],
  },
  i18n: {
    locales: ['en', 'ru'],
  },
  platform: { requires: [], optional: [] },
  cli: {
    groupMeta: [{ path: 'analytics', describe: 'Project analytics reports' }],
    commands: [{
      path: 'analytics report show', category: 'Analytics',
      describe: 'Show project AI spending and model breakdown',
      operationType: 'read' as const,
      handler: './cli/commands/report.js#default',
      flags: defineCommandFlags(reportFlags.schema),
      permissions,
      examples: ['kb analytics report show', 'kb analytics report show --resource embeddings --days 7 --json'],
    }, {
      path: 'analytics overview show', category: 'Analytics', describe: 'Show project analytics statistics',
      operationType: 'read' as const, handler: './cli/commands/overview.js#default',
      flags: defineCommandFlags(overviewFlags.schema), permissions: overviewPermissions,
    }, {
      path: 'analytics events list', category: 'Analytics', describe: 'Browse project event summaries',
      operationType: 'read' as const, handler: './cli/commands/events.js#default',
      flags: defineCommandFlags(eventsFlags.schema), permissions: eventSummaryPermissions,
    }],
  },
  rest: {
    basePath: '/v1/plugins/analytics',
    routes: [
      { method: 'GET' as const, path: '/report', description: 'Show project AI spending and model breakdown', handler: './rest/handlers/report-handler.js#default', permissions },
      { method: 'GET' as const, path: '/overview', description: 'Show project analytics statistics and usage', handler: './rest/handlers/overview-handler.js#default', permissions: overviewPermissions },
      { method: 'GET' as const, path: '/events', description: 'Browse project analytics events', handler: './rest/handlers/events-handler.js#default', permissions: eventPermissions },
    ],
  },
  studio: {
    version: 2 as const,
    remoteName: 'analyticsPlugin',
    navigation: { section: 'insights' as const },
    pages: [
      { id: 'analytics.overview', title: 'Overview', icon: 'DashboardOutlined', route: '/p/analytics/overview', entry: './OverviewPage', order: 1 },
      { id: 'analytics.events', title: 'Events', icon: 'UnorderedListOutlined', route: '/p/analytics/events', entry: './EventsPage', order: 2 },
      { id: 'analytics.llm', title: 'AI spend', icon: 'BarChartOutlined', route: '/p/analytics/llm', entry: './LlmPage', order: 3 },
      { id: 'analytics.embeddings', title: 'Embeddings', icon: 'ClusterOutlined', route: '/p/analytics/embeddings', entry: './EmbeddingsPage', order: 4 },
    ],
    menus: [
      { id: 'analytics', label: 'Analytics', icon: 'BarChartOutlined', target: 'analytics.overview', order: 40 },
      { id: 'analytics.overview', label: 'Overview', parentId: 'analytics', target: 'analytics.overview', order: 1 },
      { id: 'analytics.events', label: 'Events', parentId: 'analytics', target: 'analytics.events', order: 2 },
      { id: 'analytics.llm', label: 'AI spend', parentId: 'analytics', target: 'analytics.llm', order: 3 },
      { id: 'analytics.embeddings', label: 'Embeddings', parentId: 'analytics', target: 'analytics.embeddings', order: 4 },
    ],
  },
  permissions,
} satisfies ManifestV3;
