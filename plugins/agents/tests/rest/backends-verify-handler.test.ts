import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockLogger } from '@kb-labs/sdk/testing';
import type { PluginContextV3, RestInput } from '@kb-labs/sdk';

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

import { backendsVerifyHandler } from '../../src/rest/handlers/backends-verify-handler.js';

const tempDirs: string[] = [];

function makeMockBin(name: string, script: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-backends-rest-'));
  tempDirs.push(dir);
  const fullPath = join(dir, name);
  writeFileSync(fullPath, `#!/bin/sh\n${script}\n`, 'utf8');
  chmodSync(fullPath, 0o755);
  return fullPath;
}

function makeCtx(hostContext: Record<string, unknown> = {}): PluginContextV3 {
  return {
    host: 'rest',
    cwd: tmpdir(),
    hostContext,
    platform: { logger: mockLogger() },
  } as unknown as PluginContextV3;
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

describe('backendsVerifyHandler', () => {
  it('throws KB_AUTH_FORBIDDEN in secured mode', async () => {
    await expect(
      backendsVerifyHandler.execute(
        makeCtx({ securedMode: true, canApprove: true }),
        { params: { backendId: 'native' } } as RestInput,
      ),
    ).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN' });
  });

  it('rejects delegated tokens even in local mode', async () => {
    await expect(
      backendsVerifyHandler.execute(
        makeCtx({ securedMode: false, authContext: { source: 'api-token' } }),
        { params: { backendId: 'native' } } as RestInput,
      ),
    ).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN' });
  });

  it('rejects invalid backendId with KB_RUNTIME_INPUT_INVALID', async () => {
    await expect(
      backendsVerifyHandler.execute(
        makeCtx({ securedMode: false }),
        { params: { backendId: 'unknown-backend' } } as RestInput,
      ),
    ).rejects.toMatchObject({ code: 'KB_RUNTIME_INPUT_INVALID' });
  });

  it('verifies native and configured local CLI backends', async () => {
    const nativeRes = await backendsVerifyHandler.execute(
      makeCtx({ securedMode: false }),
      { params: { backendId: 'native' } } as RestInput,
    );
    expect(nativeRes).toMatchObject({ backendId: 'native', status: 'ready' });

    const mock = makeMockBin('codex', 'echo "Logged in (1.2.3)"');
    sdkMocks.useConfig.mockResolvedValue({ backends: { codex: { binaryPath: mock } } });
    const codexRes = await backendsVerifyHandler.execute(
      makeCtx({ securedMode: false }),
      { params: { backendId: 'codex' } } as RestInput,
    );
    expect(codexRes).toMatchObject({ backendId: 'codex', status: 'ready', version: '1.2.3' });
  });
});
