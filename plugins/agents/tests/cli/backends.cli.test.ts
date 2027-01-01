import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCapturedUI, createMockContext } from '@kb-labs/sdk/testing';
import type { PluginCommandContextV3 } from '@kb-labs/sdk';

const sdkMocks = vi.hoisted(() => ({
  useConfig: vi.fn(),
}));

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useConfig: sdkMocks.useConfig,
  };
});

import { backendsListCommand, backendsVerifyCommand } from '../../src/cli/commands/backends.js';

const tempDirs: string[] = [];

function makeMockBin(name: string, script: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-backends-cli-'));
  tempDirs.push(dir);
  const fullPath = join(dir, name);
  writeFileSync(fullPath, `#!/bin/sh\n${script}\n`, 'utf8');
  chmodSync(fullPath, 0o755);
  return fullPath;
}

function makeCliCtx(overrides: Record<string, unknown> = {}) {
  const { ui, captured } = createCapturedUI();
  const base = createMockContext({ ui });
  return {
    ctx: { ...base, ...overrides } as unknown as PluginCommandContextV3,
    captured,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  sdkMocks.useConfig.mockResolvedValue(undefined);
});

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('agent:backends:list CLI command', () => {
  it('writes human-readable backend lines unless --json is passed', async () => {
    const { ctx, captured } = makeCliCtx({ hostContext: { securedMode: false } });
    const res = await backendsListCommand.execute(ctx, {});
    expect(res).toMatchObject({ securedMode: false });
    expect(captured.writes.join('')).toContain('native\t');

    const jsonCall = makeCliCtx({ hostContext: { securedMode: false } });
    const jsonRes = await backendsListCommand.execute(jsonCall.ctx, { flags: { json: true } } as never);
    expect(jsonRes).toMatchObject({ securedMode: false });
    expect(jsonCall.captured.writes.join('')).toBe('');
  });

  it('restricts backends to native only in secured mode', async () => {
    const mock = makeMockBin('codex', 'echo "codex 1.0.0"');
    sdkMocks.useConfig.mockResolvedValue({ backends: { codex: { binaryPath: mock, enabled: true } } });
    const { ctx } = makeCliCtx({ hostContext: { securedMode: true } });
    const res = await backendsListCommand.execute(ctx, { json: true }) as {
      securedMode: boolean;
      backends: Array<{ id: string }>;
    };
    expect(res.securedMode).toBe(true);
    expect(res.backends.map((b) => b.id)).toEqual(['native']);
  });
});

describe('agent:backends:verify CLI command', () => {
  it('fails closed in secured mode and for delegated tokens', async () => {
    const secured = makeCliCtx({ hostContext: { securedMode: true } });
    expect(await backendsVerifyCommand.execute(secured.ctx, { id: 'native' })).toMatchObject({
      ok: false,
      error: { code: 'KB_AUTH_FORBIDDEN' },
    });

    const delegated = makeCliCtx({
      hostContext: { securedMode: false, authContext: { source: 'api-token' } },
    });
    expect(await backendsVerifyCommand.execute(delegated.ctx, { id: 'native' })).toMatchObject({
      ok: false,
      error: { code: 'KB_AUTH_FORBIDDEN' },
    });
  });

  it('rejects invalid backend IDs', async () => {
    const { ctx } = makeCliCtx({ hostContext: { securedMode: false } });
    const res = await backendsVerifyCommand.execute(ctx, { flags: { id: 'bogus' } } as never);
    expect(res).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_INPUT_INVALID' },
    });
  });

  it('verifies native and reports needs_login hint in non-json mode', async () => {
    const { ctx, captured } = makeCliCtx({ hostContext: { securedMode: false } });
    const nativeRes = await backendsVerifyCommand.execute(ctx, { id: 'native' });
    expect(nativeRes).toMatchObject({ backendId: 'native', status: 'ready' });
    expect(captured.writes.join('')).toContain('native: ready');

    const mock = makeMockBin('codex', 'echo "Not logged in" >&2; exit 1');
    sdkMocks.useConfig.mockResolvedValue({ backends: { codex: { binaryPath: mock } } });
    const codexCall = makeCliCtx({ hostContext: { securedMode: false } });
    const codexRes = await backendsVerifyCommand.execute(codexCall.ctx, { backend: 'codex' });
    expect(codexRes).toMatchObject({ backendId: 'codex', status: 'needs_login' });
    expect(codexCall.captured.writes.join('')).toContain('codex: needs_login');
    expect(codexCall.captured.writes.join('')).toContain('Run: codex login');
  });
});
