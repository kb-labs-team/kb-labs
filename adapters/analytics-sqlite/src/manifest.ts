/**
 * @module @kb-labs/adapters-analytics-sqlite/manifest
 * Adapter manifest for SQLite analytics adapter.
 */

import type { AdapterManifest } from '@kb-labs/sdk/adapters';

export const manifest: AdapterManifest = {
  schema: 'kb.adapter/1',
  manifestVersion: '1.0.0',
  id: 'analytics-sqlite',
  name: 'SQLite Analytics',
  version: '2.123.0',
  description: 'SQLite-based analytics adapter — concurrent writes, WAL mode, SQL analytics, no lock issues',
  author: 'KB Labs Team',
  license: 'KBPL-1.1',
  type: 'core',
  implements: 'IAnalytics',
  networkRequired: false,
  defaultFor: { analytics: [] },
  contexts: ['workspace', 'analytics', 'platformData'],
  capabilities: {
    search: true,
    custom: {
      offline: true,
      stats: true,
      sql: true,
      groupBy: true,
      breakdownBy: true,
      concurrent: true,
    },
  },
  configSchema: {
    dbPath: {
      type: 'string',
      description: 'Path to the SQLite database file (default: <KB_HOME>/state/<projectId>/analytics/analytics.sqlite)',
      pathBase: 'platformData',
      defaultPath: { root: 'projectState', segments: ['analytics', 'analytics.sqlite'] },
    },
    retentionDays: {
      type: 'number',
      integer: true,
      minimum: 1,
      minimumMessage: 'Must be a positive integer',
      default: 90,
      hint: 'kb config set --scope platform platform.adapterOptions.analytics.retentionDays 90',
      description: 'Delete analytics events older than this many days on startup',
    },
  },
};
