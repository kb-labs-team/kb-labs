import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  overview: vi.fn(),
  events: vi.fn(),
  report: vi.fn(),
}));

vi.mock('../src/project-analytics.js', () => ({
  getProjectOverview: mocks.overview,
  getProjectEvents: mocks.events,
}));

vi.mock('../src/report.js', () => ({
  runLlmReport: mocks.report,
}));

import overview from '../src/cli/commands/overview.js';
import events from '../src/cli/commands/events.js';
import report from '../src/cli/commands/report.js';

describe('@kb-labs/analytics CLI commands', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // case: S-121.14
  it('runs overview and events commands in json and text modes', async () => {
    const info = vi.fn();
    const ctx = { host: 'cli', platform: {}, ui: { info } } as never;

    const overviewPayload = {
      stats: { totalEvents: 2, byType: { sample: 2 }, bySource: { app: 2 } },
    };
    mocks.overview.mockResolvedValue(overviewPayload);
    expect(await overview.execute(ctx, { flags: { json: true }, argv: [] })).toEqual(overviewPayload);
    expect(info).not.toHaveBeenCalled();

    await overview.execute(ctx, { flags: { json: false }, argv: [] });
    expect(info).toHaveBeenCalledWith('2 events · 1 types · 1 sources');

    info.mockClear();
    const eventsPayload = {
      events: [{ ts: '2026-12-01T00:00:00.000Z', type: 'sample', source: { product: 'app' } }],
      total: 1,
      hasMore: false,
    };
    mocks.events.mockResolvedValue(eventsPayload);
    expect(await events.execute(ctx, { flags: { type: 'sample', source: 'app', limit: 50, json: true }, argv: [] } as never)).toEqual(eventsPayload);
    expect(mocks.events).toHaveBeenCalledWith(ctx, { type: 'sample', source: 'app', limit: 50, offset: undefined });
    expect(info).not.toHaveBeenCalled();

    await events.execute(ctx, { flags: { json: false }, argv: [] } as never);
    expect(info).toHaveBeenCalledWith('2026-12-01T00:00:00.000Z  sample  app');
  });

  // case: S-121.9
  it('runs report command in json and text modes', async () => {
    const info = vi.fn();
    const ctx = { host: 'cli', platform: {}, ui: { info } } as never;

    const reportPayload = {
      from: '2026-12-01',
      to: '2026-12-01',
      current: { usd: 2.5, priced: 2, calls: 2, tokens: 100 },
      previous: { usd: 1, priced: 1, calls: 1, tokens: 50 },
      changeUsd: 1.5,
      models: [{ model: 'model-a', current: { usd: 2.5, priced: 2, calls: 2, tokens: 100 }, changeUsd: 1.5 }],
      categories: [],
      daily: [],
    };
    mocks.report.mockResolvedValue(reportPayload);

    expect(await report.execute(ctx, { flags: { days: 1, 'end-date': '2026-12-01', json: true }, argv: [] } as never)).toEqual(reportPayload);
    expect(mocks.report).toHaveBeenCalledWith(ctx, { days: 1, endDate: '2026-12-01' });
    expect(info).not.toHaveBeenCalled();

    await report.execute(ctx, { flags: { days: 1, 'end-date': '2026-12-01', json: false }, argv: [] } as never);
    expect(info).toHaveBeenCalledWith(expect.stringContaining('Estimated spend $2.50 · 2 of 2 calls priced'));
    expect(info).toHaveBeenCalledWith(expect.stringContaining('model-a  $2.50  2 calls'));
  });
});
