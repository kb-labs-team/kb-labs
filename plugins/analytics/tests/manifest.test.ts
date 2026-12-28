import { describe, expect, it } from 'vitest';
import { getHandlerPermissions } from '@kb-labs/sdk/contracts';
import { manifest } from '../src/manifest.js';

describe('analytics plugin discovery', () => {
  // case: S-121.9
  it('declares a read-only report for CLI, MCP, REST and Studio', () => {
    expect(manifest.id).toBe('@kb-labs/analytics');
    expect(manifest.rest.basePath).toBe('/v1/plugins/analytics');
    const reportRoute = manifest.rest.routes.find(route => route.method === 'GET' && route.path === '/report');
    expect(reportRoute).toEqual(expect.objectContaining({
      method: 'GET',
      path: '/report',
      description: expect.any(String),
      handler: expect.any(String),
      permissions: expect.objectContaining({
        platform: {
          analyticsRead: {
            types: [
              'llm.completion.completed',
              'llm.chatWithTools.completed',
              'llm.stream.completed',
              'embeddings.embed.completed',
              'embeddings.embedBatch.completed',
            ],
          },
        },
        quotas: { timeoutMs: 30000, memoryMb: 256 },
      }),
    }));
    expect(reportRoute?.permissions?.platform?.analyticsRead).not.toHaveProperty('projectStats');
    expect(reportRoute?.permissions?.platform?.analyticsRead).not.toHaveProperty('projectEvents');
    expect(reportRoute?.permissions?.platform?.analyticsRead).not.toHaveProperty('payload');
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
