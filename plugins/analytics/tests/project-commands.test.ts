import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ overview: vi.fn(), events: vi.fn() }));
vi.mock('../src/project-analytics.js', () => ({
  getProjectOverview: mocks.overview, getProjectEvents: mocks.events,
}));
import overview from '../src/cli/commands/overview.js';
import events from '../src/cli/commands/events.js';

describe('Project Analytics commands', () => {
  // case: S-121.14
  it('passes project context and event filters to the shared services', async () => {
    const ctx = { host: 'cli', platform: {} } as never;
    mocks.overview.mockResolvedValue({ stats: { totalEvents: 2 } });
    mocks.events.mockResolvedValue({ events: [], total: 0, hasMore: false });
    expect(await overview.execute(ctx, { flags: { json: true }, argv: [] })).toEqual({ stats: { totalEvents: 2 } });
    await events.execute(ctx, { flags: { type: 'sample', source: 'app', limit: 50, json: true }, argv: [] } as never);
    expect(mocks.overview).toHaveBeenCalledWith(ctx);
    expect(mocks.events).toHaveBeenCalledWith(ctx, { type: 'sample', source: 'app', limit: 50, offset: undefined });
  });
});
