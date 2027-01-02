import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdapterUnavailableError, ErrorEnvelopeError, createErrorEnvelope } from '@kb-labs/sdk';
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
  it('writes JSON via ctx.ui.write (never ui.json) when --agent or --format json is set without --json', async () => {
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

    const uiWrite = vi.fn();
    const throwingJson = vi.fn(() => {
      throw new Error('KB_PLUGIN_CONTRACT_VIOLATION: ui.json is forbidden in V3 CLI handlers');
    });
    const guardedCtx = {
      ...ctx,
      ui: { ...ctx.ui, write: uiWrite, json: throwingJson },
    } as unknown as Parameters<typeof askCommand.execute>[0];

    const agentRes = await askCommand.execute(guardedCtx, {
      argv: [],
      flags: { text: 'verifyToken', index: 'code', mode: 'instant', snippet: undefined, format: undefined, agent: true, json: false },
    });
    expect(throwingJson).not.toHaveBeenCalled();
    expect(uiWrite).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(uiWrite.mock.calls[0]?.[0]))).toEqual(agentRes);
    expect(ctx.ui.success).not.toHaveBeenCalled();

    const formatRes = await askCommand.execute(guardedCtx, {
      argv: [],
      flags: { text: 'verifyToken', index: 'code', mode: 'instant', snippet: undefined, format: 'json', agent: false, json: false },
    });
    expect(throwingJson).not.toHaveBeenCalled();
    expect(uiWrite).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(uiWrite.mock.calls[1]?.[0]))).toEqual(formatRes);

    // When --json is already true, executeCommandV3 handles serialization so ask does not double-emit.
    await askCommand.execute(guardedCtx, {
      argv: [],
      flags: { text: 'verifyToken', index: 'code', mode: 'instant', snippet: undefined, format: undefined, agent: true, json: true },
    });
    expect(uiWrite).toHaveBeenCalledTimes(2);
    expect(throwingJson).not.toHaveBeenCalled();
  });

  // case: S-016.5
  it('falls back to process.stdout.write when ctx.ui.write is unavailable', async () => {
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
    const { write: _omitWrite, json: _omitJson, ...uiWithoutWrite } = ctx.ui;
    const ctxWithoutWrite = { ...ctx, ui: uiWithoutWrite } as unknown as Parameters<typeof askCommand.execute>[0];

    const res = await askCommand.execute(ctxWithoutWrite, {
      argv: [],
      flags: { text: 'verifyToken', index: 'code', mode: 'instant', snippet: undefined, format: undefined, agent: true, json: false },
    });

    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(writeSpy.mock.calls[0]?.[0]))).toEqual(res);
  });

  // case: S-016.6
  it('fails with missing-LLM envelope when llm throws AdapterUnavailableError or ErrorEnvelopeError even on empty index', async () => {
    const ws = makeTestWorkspace({});
    tempDirs.push(ws.cwd);

    const failingCases = [
      () => new AdapterUnavailableError('llm', 'not-configured'),
      () => new ErrorEnvelopeError(createErrorEnvelope('KB_ADAPTER_NOT_CONFIGURED', {
        details: { service: 'llm', adapter: 'platform.adapters.llm', command: 'kb marketplace bind llm @kb-labs/adapters-openai' },
      })),
    ];

    for (const makeErr of failingCases) {
      const llm = {
        complete: vi.fn(async () => {
          throw makeErr();
        }),
        stream: vi.fn(),
        getProtocolVersion: () => '1.0',
      };
      const { ctx, cleanup } = createTestContext({
        pluginId: '@kb-labs/mind',
        host: 'cli',
        cwd: ws.cwd,
        platform: { ...ws.services, llm },
      });
      cleanups.push(cleanup);

      const res = await askCommand.execute(ctx, {
        argv: [],
        flags: { text: 'what is here?', index: 'code', mode: 'auto', snippet: undefined, format: undefined, agent: true, json: false },
      });

      expect(res).toMatchObject({
        ok: false,
        error: {
          code: 'KB_ADAPTER_NOT_CONFIGURED',
          details: { service: 'llm' },
        },
      });
      expect(llm.complete).toHaveBeenCalled();
    }
  });
});
