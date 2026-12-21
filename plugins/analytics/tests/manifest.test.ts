import { describe, expect, it } from 'vitest';
import { filterTools } from '../../../services/mcp/app/src/mcp/tool-builder.js';
import { getHandlerPermissions } from '../../../core/plugin-contracts/src/manifest.js';
import { manifest } from '../src/manifest.js';

describe('analytics plugin discovery', () => {
  // case: S-121.9
  it('declares a read-only report for CLI, MCP, REST and Studio', () => {
    expect(manifest.id).toBe('@kb-labs/analytics');
    expect(manifest.rest.basePath).toBe('/v1/plugins/analytics');
    expect(manifest.rest.routes).toEqual(expect.arrayContaining([{ method: 'GET', path: '/report', description: expect.any(String), handler: expect.any(String) }]));
    expect(manifest.studio.pages).toMatchObject([
      { route: '/p/analytics/overview', entry: './OverviewPage' },
      { route: '/p/analytics/events', entry: './EventsPage' },
      { route: '/p/analytics/llm', title: 'AI spend', entry: './LlmPage' },
      { route: '/p/analytics/embeddings', entry: './EmbeddingsPage' },
    ]);
    const snapshot: Parameters<typeof filterTools>[0] = { manifests: [{
      pluginId: manifest.id, pluginRoot: '/plugin', manifest,
      source: { kind: 'local', path: '/plugin' }, packageName: manifest.id,
      scope: 'platform', origin: 'node_modules', manifestPath: '/plugin/dist/manifest.js', manifestKind: 'static',
    }] };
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

  // case: S-121.14
  it('scopes event payload and project statistics permissions to the intended handlers', () => {
    const events = manifest.cli.commands.find(command => command.path === 'analytics events list');
    expect(events?.permissions?.platform?.analyticsRead).toMatchObject({ projectEvents: true });
    expect(events?.permissions?.platform?.analyticsRead).not.toHaveProperty('payload', true);
    expect(getHandlerPermissions(manifest, 'cli', 'analytics events list').platform?.analyticsRead)
      .toMatchObject({ projectEvents: true });
    expect(getHandlerPermissions(manifest, 'cli', 'analytics events list').platform?.analyticsRead?.payload).toBeUndefined();
    expect(getHandlerPermissions(manifest, 'rest', 'GET /events').platform?.analyticsRead)
      .toMatchObject({ projectEvents: true, payload: true });
    expect(getHandlerPermissions(manifest, 'rest', 'GET /overview').platform?.analyticsRead)
      .toMatchObject({ projectStats: true });
  });
});
