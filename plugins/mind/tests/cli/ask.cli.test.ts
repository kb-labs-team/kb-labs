import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestContext } from '@kb-labs/sdk/testing';
import { resolveMindConfig } from '../../src/contracts/index.js';
import { createMind } from '../../src/core/index.js';
import { makeTestWorkspace } from '../../src/core/testing.js';
import askCommand from '../../src/cli/commands/ask.js';

describe('@kb-labs/mind ask CLI command', () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    vi.restoreAllMocks();
  });

  // case: S-016.1, S-016.5
  it('writes JSON via ui.json when --agent or --format json is set without --json', async () => {
    const ws = makeTestWorkspace({
      'src/auth.ts': 'export function verifyToken(token: string) { return token.length > 0; }',
    });
    tempDirs.push(ws.cwd);

    const mind = createMind(ws.services, resolveMindConfig({}), { cwd: ws.cwd, now: () => 1_000 });
    await mind.index({ indexId: 'code', scope: 'src/' });

    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/mind',
      host: 'cli',
      cwd: ws.cwd,
      platform: ws.services,
    });
    cleanups.push(cleanup);

    const agentRes = await askCommand.execute(ctx, {
      argv: [],
      flags: { text: 'verifyToken', index: 'code', mode: 'instant', snippet: undefined, format: undefined, agent: true, json: false },
    });
    expect(ctx.ui.json).toHaveBeenCalledTimes(1);
    expect(ctx.ui.json).toHaveBeenCalledWith(agentRes);
    expect(ctx.ui.success).not.toHaveBeenCalled();

    const formatRes = await askCommand.execute(ctx, {
      argv: [],
      flags: { text: 'verifyToken', index: 'code', mode: 'instant', snippet: undefined, format: 'json', agent: false, json: false },
    });
    expect(ctx.ui.json).toHaveBeenCalledTimes(2);
    expect(ctx.ui.json).toHaveBeenCalledWith(formatRes);

    // When --json is already true, executeCommandV3 handles serialization so ask does not double-emit.
    await askCommand.execute(ctx, {
      argv: [],
      flags: { text: 'verifyToken', index: 'code', mode: 'instant', snippet: undefined, format: undefined, agent: true, json: true },
    });
    expect(ctx.ui.json).toHaveBeenCalledTimes(2);
  });

  // case: S-016.5
  it('falls back to process.stdout.write when ctx.ui.json is unavailable', async () => {
    const ws = makeTestWorkspace({
      'src/auth.ts': 'export function verifyToken(token: string) { return token.length > 0; }',
    });
    tempDirs.push(ws.cwd);

    const mind = createMind(ws.services, resolveMindConfig({}), { cwd: ws.cwd, now: () => 1_000 });
    await mind.index({ indexId: 'code', scope: 'src/' });

    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/mind',
      host: 'cli',
      cwd: ws.cwd,
      platform: ws.services,
    });
    cleanups.push(cleanup);

    const writeSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const { json: _omitJson, ...uiWithoutJson } = ctx.ui;
    const ctxWithoutJson = { ...ctx, ui: uiWithoutJson } as unknown as Parameters<typeof askCommand.execute>[0];

    const res = await askCommand.execute(ctxWithoutJson, {
      argv: [],
      flags: { text: 'verifyToken', index: 'code', mode: 'instant', snippet: undefined, format: undefined, agent: true, json: false },
    });

    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(writeSpy.mock.calls[0]?.[0]))).toEqual(res);
  });
});
