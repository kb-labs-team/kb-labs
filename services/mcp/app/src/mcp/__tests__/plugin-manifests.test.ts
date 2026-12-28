import { expect, it } from 'vitest';
import type { ManifestV3 } from '@kb-labs/plugin-contracts';
import { filterTools } from '../tool-builder.js';

const analyticsFixture: ManifestV3 = {
  schema: 'kb.plugin/3',
  id: '@kb-labs/analytics',
  version: '0.1.0',
  display: { name: 'Analytics', description: 'Project analytics fixture' },
  cli: {
    commands: [
      {
        path: 'analytics report show',
        category: 'Analytics',
        describe: 'Show project AI spending and model breakdown',
        operationType: 'read',
        handler: './cli/commands/report.js#default',
        flags: [
          { name: 'resource', type: 'string', description: 'Resource filter' },
          { name: 'days', type: 'number', description: 'Lookback window in days' },
          { name: 'end-date', type: 'string', description: 'Inclusive end date' },
          { name: 'model', type: 'string', description: 'Model name filter' },
        ],
      },
      {
        path: 'analytics overview show',
        category: 'Analytics',
        describe: 'Show project analytics statistics',
        operationType: 'read',
        handler: './cli/commands/overview.js#default',
      },
      {
        path: 'analytics events list',
        category: 'Analytics',
        describe: 'Browse project event summaries',
        operationType: 'read',
        handler: './cli/commands/events.js#default',
      },
    ],
  },
};

const opsFixture: ManifestV3 = {
  schema: 'kb.plugin/3',
  id: '@kb-labs/ops',
  version: '0.1.0',
  display: { name: 'Ops Monitor', description: 'Infrastructure monitoring fixture' },
  cli: {
    commands: [
      { path: 'ops status', category: 'Ops', operationType: 'read', describe: 'Compact triage summary', handler: './cli/commands/status.js#default' },
      { path: 'ops diagnose', category: 'Ops', operationType: 'read', describe: 'Active anomalies', handler: './cli/commands/diagnose.js#default' },
      { path: 'ops run', category: 'Ops', operationType: 'mutate', describe: 'Trigger collection run', handler: './cli/commands/collect.js#default' },
      { path: 'ops container list', category: 'Ops', operationType: 'read', describe: 'List containers', handler: './cli/commands/container-list.js#default' },
      { path: 'ops container inspect', category: 'Ops', operationType: 'read', describe: 'Inspect container', handler: './cli/commands/container-inspect.js#default' },
      { path: 'ops container logs', category: 'Ops', operationType: 'read', describe: 'Container logs', handler: './cli/commands/container-logs.js#default' },
      { path: 'ops backup inspect', category: 'Ops', operationType: 'read', describe: 'Inspect backup', handler: './cli/commands/backup-inspect.js#default' },
      { path: 'ops resources show', category: 'Ops', operationType: 'read', describe: 'Host resources', handler: './cli/commands/resources-show.js#default' },
      { path: 'ops diff', category: 'Ops', operationType: 'read', describe: 'Snapshot diff', handler: './cli/commands/diff.js#default' },
      { path: 'ops history', category: 'Ops', operationType: 'read', describe: 'Snapshot history', handler: './cli/commands/history.js#default' },
    ],
  },
};

function snapshotFor(manifest: ManifestV3): Parameters<typeof filterTools>[0] {
  return { manifests: [{
    pluginId: manifest.id, pluginRoot: '/plugin', manifest,
    source: { kind: 'local', path: '/plugin' }, packageName: manifest.id,
    scope: 'platform', origin: 'node_modules', manifestPath: '/plugin/dist/manifest.js', manifestKind: 'static',
  }] };
}

it('discovers multi-segment analytics commands and typed hyphenated flags from a manifest', () => {
  const snapshot = snapshotFor(analyticsFixture);
  const tools = filterTools(snapshot, () => true);
  expect(tools).toEqual(expect.arrayContaining([expect.objectContaining({
    name: 'kb-labs-analytics__analytics_report_show',
    commandPath: 'analytics report show',
    operationType: 'read',
    inputSchema: expect.objectContaining({ type: 'object', properties: expect.objectContaining({
      resource: expect.objectContaining({ type: 'string' }),
      days: expect.objectContaining({ type: 'number' }),
      'end-date': expect.objectContaining({ type: 'string' }),
      model: expect.objectContaining({ type: 'string' }),
    }) }),
  })]));
  expect(tools).toEqual(expect.arrayContaining([
    expect.objectContaining({ commandPath: 'analytics overview show', operationType: 'read' }),
    expect.objectContaining({ commandPath: 'analytics events list', operationType: 'read' }),
  ]));
  expect(filterTools(snapshot, () => false)).toEqual([]);
});

it('discovers multi-segment ops read and mutate commands from a manifest', () => {
  const snapshot = snapshotFor(opsFixture);
  const tools = filterTools(snapshot, () => true);
  expect(tools.map((t) => t.commandPath)).toEqual(
    expect.arrayContaining([
      'ops status',
      'ops diagnose',
      'ops run',
      'ops container list',
      'ops container inspect',
      'ops container logs',
      'ops backup inspect',
      'ops resources show',
      'ops diff',
      'ops history',
    ]),
  );
  expect(tools.find((t) => t.commandPath === 'ops run')?.operationType).toBe('mutate');
});
