import { describe, expect, it } from 'vitest';
import { getHandlerPermissions } from '@kb-labs/sdk/contracts';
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
