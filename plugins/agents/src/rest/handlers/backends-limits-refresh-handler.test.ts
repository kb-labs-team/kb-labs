import { describe, expect, it, vi } from 'vitest';
import { PluginError, type PluginContextV3, type RestInput } from '@kb-labs/sdk';

const mockConfig = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useConfig: vi.fn(async () => mockConfig.value),
    useCache: vi.fn(() => undefined),
  };
});

import { backendsLimitsRefreshHandler } from './backends-limits-refresh-handler.js';

function makeCtx(overrides: Partial<PluginContextV3> = {}): PluginContextV3 {
  return {
    tenantId: 'local',
    projectId: 'proj-1',
    cwd: '/tmp/proj-1',
    hostContext: { securedMode: false },
    caller: { userId: 'local-operator' },
    ...overrides,
  } as unknown as PluginContextV3;
}

describe('rest/handlers/backends-limits-refresh-handler', () => {
  it('rejects limit refresh in secured mode with KB_AUTH_FORBIDDEN', async () => {
    mockConfig.value = {};
    await expect(
      backendsLimitsRefreshHandler.execute(
        makeCtx({ hostContext: { securedMode: true } }),
        { params: { backendId: 'agy' } } as unknown as RestInput,
      ),
    ).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN' });
  });

  it('rejects delegated non-human api-token callers', async () => {
    mockConfig.value = {};
    await expect(
      backendsLimitsRefreshHandler.execute(
        makeCtx({ hostContext: { securedMode: false, headers: { 'x-kb-auth-source': 'api-token' } } }),
        { params: { backendId: 'agy' } } as unknown as RestInput,
      ),
    ).rejects.toBeInstanceOf(PluginError);
  });

  it('rejects invalid backend IDs with KB_RUNTIME_INPUT_INVALID', async () => {
    mockConfig.value = {};
    await expect(
      backendsLimitsRefreshHandler.execute(
        makeCtx(),
        { params: { backendId: 'unknown-runner' } } as unknown as RestInput,
      ),
    ).rejects.toMatchObject({ code: 'KB_RUNTIME_INPUT_INVALID' });
  });

  it('rejects disabled external runner with KB_AUTH_FORBIDDEN', async () => {
    mockConfig.value = { backends: { agy: { enabled: false } } };
    await expect(
      backendsLimitsRefreshHandler.execute(
        makeCtx(),
        { params: { backendId: 'agy' } } as unknown as RestInput,
      ),
    ).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN' });
  });
});
