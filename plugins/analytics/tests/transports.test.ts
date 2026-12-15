import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ runLlmReport: vi.fn() }));
vi.mock('../src/report.js', () => ({ runLlmReport: mocks.runLlmReport }));

import command from '../src/cli/commands/report.js';
import handler from '../src/rest/handlers/report-handler.js';
import { parseLlmReportInput } from '../src/contracts.js';

describe('analytics report transports', () => {
  // case: S-121.9
  it('passes the same normalized input and context to the shared report for CLI and REST', async () => {
    const report = { schema: 'kb.llm-report/v1', total: 12.345 };
    mocks.runLlmReport.mockResolvedValue(report);
    const ctx = { host: 'cli', platform: {}, ui: {} };
    const flags = { resource: 'llm', days: 7, 'end-date': '2026-12-15', 'run-id': undefined, model: 'model-a', json: true };
    const cliResult = await command.execute(ctx as never, { flags, argv: [] });
    const restResult = await handler.execute(ctx as never, {
      query: { days: '7', endDate: '2026-12-15', model: 'model-a' },
    });
    expect(cliResult).toEqual(report);
    expect(restResult).toEqual(report);
    expect(mocks.runLlmReport).toHaveBeenNthCalledWith(1, ctx, { resource: 'llm', days: 7, endDate: '2026-12-15', model: 'model-a' });
    expect(mocks.runLlmReport).toHaveBeenNthCalledWith(2, ctx, { days: 7, endDate: '2026-12-15', model: 'model-a' });
  });

  // case: S-121.9
  it('leads with spend and coverage in interactive output', async () => {
    const info = vi.fn();
    mocks.runLlmReport.mockResolvedValue({
      from: '2026-12-01', to: '2026-12-07', current: { usd: 2, priced: 2, calls: 3, tokens: 150 },
      changeUsd: null, models: [],
    });
    await command.execute({ host: 'cli', platform: {}, ui: { info } } as never, { flags: { resource: 'llm', days: 7, 'end-date': '2026-12-07', 'run-id': undefined, model: 'model-a', json: false }, argv: [] });
    expect(info).toHaveBeenCalledWith(expect.stringContaining('$2.00 · 2 of 3 calls priced'));
  });

  it('rejects invalid input before reading analytics', async () => {
    mocks.runLlmReport.mockClear();
    for (const input of [{ days: '0' }, { days: '32' }, { days: '2.5' }, { endDate: '2026-02-30' }, { model: ['a', 'b'] }]) {
      expect(() => parseLlmReportInput(input)).toThrow();
    }
    await expect(handler.execute({} as never, { query: { days: '32' } })).rejects.toThrow();
    expect(mocks.runLlmReport).not.toHaveBeenCalled();
  });
});
