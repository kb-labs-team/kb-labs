// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackendDescriptorDto, BackendVerifyDto } from '../../src/studio/hooks/useAgentHarness.js';
import { useAgentHarness } from '../../src/studio/hooks/useAgentHarness.js';

const mockState = vi.hoisted(() => ({
  backendsData: undefined as { securedMode: boolean; backends: BackendDescriptorDto[] } | undefined,
  verifyMutateAsync: vi.fn<(input: { backendId: string }) => Promise<BackendVerifyDto>>(),
}));

vi.mock('@kb-labs/sdk/studio', () => ({
  useData: () => ({
    data: mockState.backendsData,
    isLoading: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  }),
  useMutateData: () => ({
    mutateAsync: mockState.verifyMutateAsync,
    isLoading: false,
  }),
}));

const nativeRunner: BackendDescriptorDto = {
  id: 'native',
  label: 'Native',
  kind: 'native',
  implemented: true,
  localOnly: false,
  available: true,
  enabled: true,
};

const codexRunner: BackendDescriptorDto = {
  id: 'codex',
  label: 'Codex CLI',
  kind: 'cli',
  implemented: true,
  localOnly: true,
  available: true,
  enabled: true,
};

const disabledRunner: BackendDescriptorDto = {
  id: 'disabled-cli',
  label: 'Disabled CLI',
  kind: 'cli',
  implemented: true,
  localOnly: true,
  available: true,
  enabled: false,
};

const altCliRunner: BackendDescriptorDto = {
  id: 'claude-cli',
  label: 'Claude CLI',
  kind: 'cli',
  implemented: true,
  localOnly: true,
  available: true,
  enabled: true,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('useAgentHarness', () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    sessionStorage.clear();
    fetchMock.mockReset();
    mockState.verifyMutateAsync.mockReset();
    mockState.backendsData = {
      securedMode: false,
      backends: [nativeRunner, disabledRunner, altCliRunner, codexRunner],
    };
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('discovers available runners, prefers codex, and shows onboarding after settings load', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({
      ok: true,
      data: {
        expectedRevision: 'rev-1',
        ownLayer: { backends: {} },
      },
    }));

    const { result } = renderHook(() => useAgentHarness('proj-1'));

    await waitFor(() => {
      expect(result.current.showOnboardingCard).toBe(true);
    });

    expect(result.current.availableRunners.map((r) => r.id)).toEqual(['native', 'claude-cli', 'codex']);
    expect(result.current.detectedCliHarness?.id).toBe('codex');
    expect(result.current.effectiveDefaultBackend).toBe('native');
    expect(result.current.getRunnerCapabilities('codex')?.label).toBe('Codex CLI');
    expect(result.current.getRunnerCapabilities('disabled-cli')).toBeUndefined();
  });

  it('falls back to native in securedMode and hides detected CLI harness', async () => {
    mockState.backendsData = {
      securedMode: true,
      backends: [nativeRunner, codexRunner],
    };
    fetchMock.mockResolvedValueOnce(jsonResponse({
      ownLayer: { backends: { defaultBackend: 'codex' } },
    }));

    const { result } = renderHook(() => useAgentHarness('proj-1'));

    await waitFor(() => {
      expect(result.current.securedMode).toBe(true);
    });
    expect(result.current.detectedCliHarness).toBeNull();
    expect(result.current.effectiveDefaultBackend).toBe('native');
    expect(result.current.showOnboardingCard).toBe(false);
  });

  it('falls back to non-codex CLI runner and handles settings fetch errors gracefully', async () => {
    mockState.backendsData = {
      securedMode: false,
      backends: [nativeRunner, altCliRunner],
    };
    fetchMock.mockRejectedValueOnce(new Error('offline'));

    const { result } = renderHook(() => useAgentHarness('proj-1'));

    await waitFor(() => {
      expect(result.current.showOnboardingCard).toBe(true);
    });
    expect(result.current.detectedCliHarness?.id).toBe('claude-cli');
  });

  it('verifies backends idempotently, connects only when requested, and handles errors', async () => {
    fetchMock.mockImplementation(async (_url, init) => {
      if (init?.method === 'PATCH') {
        return jsonResponse({
          ok: true,
          data: {
            expectedRevision: 'rev-2',
            ownLayer: { backends: { defaultBackend: 'codex' } },
          },
        });
      }
      return jsonResponse({ ok: true, data: { expectedRevision: 'rev-1', ownLayer: {} } });
    });

    let resolveVerify: ((value: BackendVerifyDto) => void) | undefined;
    mockState.verifyMutateAsync.mockImplementationOnce(
      () => new Promise<BackendVerifyDto>((resolve) => { resolveVerify = resolve; }),
    );

    const { result } = renderHook(() => useAgentHarness('proj-1'));
    await waitFor(() => {
      expect(result.current.showOnboardingCard).toBe(true);
    });

    let firstPromise!: Promise<BackendVerifyDto | null>;
    let secondResult: BackendVerifyDto | null = {
      backendId: 'placeholder',
      status: 'error',
      checkedAt: '',
    };
    await act(async () => {
      firstPromise = result.current.verifyBackend('codex', { connectOnReady: true });
      secondResult = await result.current.verifyBackend('codex');
    });

    expect(secondResult).toBeNull();
    expect(result.current.isVerifying).toBe(true);
    expect(result.current.verifyingBackendId).toBe('codex');

    await act(async () => {
      resolveVerify?.({
        backendId: 'codex',
        status: 'ready',
        checkedAt: '2026-01-01T00:00:00.000Z',
      });
      await firstPromise;
    });

    expect(result.current.isVerifying).toBe(false);
    expect(result.current.verifyState?.status).toBe('ready');
    expect(result.current.verifyByBackend.codex?.status).toBe('ready');
    expect(result.current.effectiveDefaultBackend).toBe('codex');

    const patchCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH');
    expect(patchCall).toBeDefined();
    expect(JSON.parse(String(patchCall?.[1]?.body))).toMatchObject({
      pluginId: '@kb-labs/agents',
      scope: 'user',
      projectId: 'proj-1',
      expectedRevision: 'rev-1',
      set: { 'backends.defaultBackend': 'codex' },
    });

    mockState.verifyMutateAsync.mockRejectedValueOnce(new Error('spawn failed'));
    let failedResult: BackendVerifyDto | null = null;
    await act(async () => {
      failedResult = await result.current.verifyBackend('codex');
    });
    expect(failedResult).toMatchObject({
      backendId: 'codex',
      status: 'error',
      code: 'KB_BACKEND_VERIFY_FAILED',
      message: 'spawn failed',
    });
  });

  it('handles 409 conflicts, HTTP errors, dismissLater, dismissPermanently, and resetOnboarding', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ expectedRevision: 'rev-1', ownLayer: {} }))
      .mockResolvedValueOnce(jsonResponse({}, 409))
      .mockResolvedValueOnce(jsonResponse({ expectedRevision: 'rev-2', ownLayer: {} }))
      .mockResolvedValueOnce(jsonResponse({}, 500))
      .mockResolvedValueOnce(jsonResponse({ expectedRevision: 'rev-3', ownLayer: { backends: { onboardingDismissed: true } } }))
      .mockResolvedValueOnce(jsonResponse({ expectedRevision: 'rev-4', ownLayer: { backends: { onboardingDismissed: false } } }));

    const { result } = renderHook(() => useAgentHarness('proj-1'));
    await waitFor(() => {
      expect(result.current.showOnboardingCard).toBe(true);
    });

    act(() => {
      result.current.dismissLater();
    });
    expect(sessionStorage.getItem('kb-agent-onboarding-later:proj-1')).toBe('1');
    expect(result.current.showOnboardingCard).toBe(false);
    expect(result.current.onboardingDismissed).toBe(true);

    await act(async () => {
      await result.current.chooseDefaultBackend('codex');
    });
    expect(result.current.settingsError).toBe('KB_CONFIG_CONFLICT');

    await act(async () => {
      await result.current.chooseBackendPreferences({ defaultModel: 'm1', defaultEffort: 'high' });
    });
    expect(result.current.settingsError).toBe('HTTP_500');

    await act(async () => {
      await result.current.dismissPermanently();
    });
    expect(result.current.onboardingDismissed).toBe(true);

    let resetOk = false;
    await act(async () => {
      resetOk = await result.current.resetOnboarding();
    });
    expect(resetOk).toBe(true);
    expect(sessionStorage.getItem('kb-agent-onboarding-later:proj-1')).toBeNull();
    expect(result.current.onboardingDismissed).toBe(false);
  });

  it('persists preferences locally without fetch when projectId is null', async () => {
    const { result } = renderHook(() => useAgentHarness(null));

    await act(async () => {
      await result.current.chooseBackendPreferences({
        defaultBackend: 'codex',
        defaultModel: 'gpt-5',
        defaultEffort: 'low',
      });
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current.effectiveDefaultBackend).toBe('codex');
    expect(result.current.persistedDefaultModel).toBe('gpt-5');
    expect(result.current.persistedDefaultEffort).toBe('low');
  });
});
