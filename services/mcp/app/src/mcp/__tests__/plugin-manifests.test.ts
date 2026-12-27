import { expect, it } from 'vitest';
import { manifest as analytics } from '@kb-labs/analytics/plugin-manifest';
import { manifest as ops } from '@kb-labs/ops/plugin-manifest';
import { filterTools } from '../tool-builder.js';

function snapshotFor(manifest: typeof analytics | typeof ops): Parameters<typeof filterTools>[0] {
  return { manifests: [{
    pluginId: manifest.id, pluginRoot: '/plugin', manifest,
    source: { kind: 'local', path: '/plugin' }, packageName: manifest.id,
    scope: 'platform', origin: 'node_modules', manifestPath: '/plugin/dist/manifest.js', manifestKind: 'static',
  }] };
}

// case: S-121.9
it('discovers analytics commands from the packaged manifest', () => {
  const snapshot = snapshotFor(analytics);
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

// case: S-379.8
it('discovers ops commands from the packaged manifest', () => {
  const snapshot = snapshotFor(ops);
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
});
