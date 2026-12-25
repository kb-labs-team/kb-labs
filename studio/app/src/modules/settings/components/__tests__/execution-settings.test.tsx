/** @vitest-environment jsdom */
import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { DataSources } from '@kb-labs/studio-data-client';
import { _setAuthClientForTesting, authClient } from '@/auth/shared-client';
import { DataSourcesContext } from '@/providers/data-sources-provider';
import { SettingsProvider } from '@/providers/settings-provider';
import { CloudOutageFallbackHost } from '../cloud-outage-fallback-host';
import {
  ExecutionSettings,
  executeWithCloudFallback,
  isCloudOutageConfirmError,
} from '../execution-settings';

describe('ExecutionSettings residency inheritance and cloud outage confirmation', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    _setAuthClientForTesting(null);
    vi.restoreAllMocks();
  });

  // case: S-425.1
  it('sends PATCH with { executionResidency: null } and resets select value when Default is chosen', async () => {
    const mockFetch = vi.fn().mockResolvedValue({});
    _setAuthClientForTesting({
      fetch: <T = unknown>(path: string, init?: RequestInit) => mockFetch(path, init) as Promise<T>,
    });

    const sources = {
      projects: {
        listProjects: vi.fn().mockResolvedValue([
          { id: 'prj-alpha', name: 'Alpha', executionResidency: 'local-only' },
        ]),
      },
    } as unknown as DataSources;

    localStorage.setItem(
      'kb-studio-settings',
      JSON.stringify({
        execution: {
          defaultMode: 'prefer-local',
          projectOverrides: { 'prj-alpha': 'local-only' },
        },
      }),
    );

    render(
      <SettingsProvider>
        <DataSourcesContext.Provider value={sources}>
          <ExecutionSettings />
        </DataSourcesContext.Provider>
      </SettingsProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('Alpha')).toBeDefined();
    });

    const alphaSelect = screen.getByRole('combobox', { name: 'Execution mode for Alpha' });
    const alphaRoot = alphaSelect.closest('.ant-select')!;
    expect(alphaRoot.querySelector('.ant-select-selection-item')?.textContent).toBe('Local only');

    fireEvent.mouseDown(alphaSelect);
    const defaultOption = await screen.findByTitle('Default (Prefer local)');
    fireEvent.click(defaultOption);

    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith(
        '/v1/projects/prj-alpha/execution-residency',
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ executionResidency: null }),
        },
      );
    });

    await waitFor(() => {
      expect(alphaRoot.querySelector('.ant-select-selection-item')?.textContent).toBe(
        'Default (Prefer local)',
      );
    });

    const stored = JSON.parse(localStorage.getItem('kb-studio-settings') ?? '{}');
    expect(stored.execution?.projectOverrides?.['prj-alpha']).toBeUndefined();
  });

  // case: S-425.2
  it('detects cloud outage confirmation errors and retries execution with localFallbackConfirmed: true', async () => {
    // Plain 409 and local-only residency 409 must NOT be treated as cloud outage prompts
    expect(isCloudOutageConfirmError({ status: 409 })).toBe(false);
    expect(
      isCloudOutageConfirmError({
        status: 409,
        body: {
          ok: false,
          error: {
            code: 'KB_CONFIG_CONFLICT',
            message: 'Execution blocked by local-only policy',
            details: { path: 'projects/p1/executionResidency' },
          },
        },
      }),
    ).toBe(false);
    expect(
      isCloudOutageConfirmError({
        status: 409,
        body: {
          ok: false,
          error: {
            code: 'KB_CONFIG_CONFLICT',
            message: 'Cloud unreachable — run locally?',
            details: { path: 'projects/p1/executionResidency/cloudFallback' },
          },
        },
      }),
    ).toBe(true);
    expect(
      isCloudOutageConfirmError({ details: { path: 'projects/p1/executionResidency/cloudFallback' } }),
    ).toBe(true);
    expect(
      isCloudOutageConfirmError({ message: 'Cloud unreachable — run locally?' }),
    ).toBe(true);
    expect(
      isCloudOutageConfirmError({ details: { reason: 'cloud_unreachable_confirm_local' } }),
    ).toBe(true);
    expect(
      isCloudOutageConfirmError({ error: { details: { reason: 'cloud_unreachable_confirm_local' } } }),
    ).toBe(true);
    expect(isCloudOutageConfirmError({ status: 500 })).toBe(false);
    expect(isCloudOutageConfirmError(new Error('network down'))).toBe(false);

    const invoke = vi
      .fn()
      .mockRejectedValueOnce({
        status: 409,
        details: { reason: 'cloud_unreachable_confirm_local' },
      })
      .mockResolvedValueOnce({ ok: true, executionId: 'exec-local-1' });
    const onResult = vi.fn();

    render(
      <SettingsProvider>
        <ExecutionSettings
          projects={[{ id: 'prj-cloud', name: 'Cloud App' }]}
          pendingExecution={{
            projectName: 'Cloud App',
            requestPayload: { projectId: 'prj-cloud', handlerId: 'commit:run' },
            invoke,
            onResult,
          }}
        />
      </SettingsProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('Cloud unreachable — run locally?')).toBeDefined();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Run locally' }));

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledTimes(2);
      expect(invoke).toHaveBeenNthCalledWith(1, {
        projectId: 'prj-cloud',
        handlerId: 'commit:run',
      });
      expect(invoke).toHaveBeenNthCalledWith(2, {
        projectId: 'prj-cloud',
        handlerId: 'commit:run',
        localFallbackConfirmed: true,
      });
      expect(onResult).toHaveBeenCalledWith({ ok: true, executionId: 'exec-local-1' });
    });

    // Direct helper cancellation resolves undefined without retrying
    const cancelInvoke = vi.fn().mockRejectedValueOnce({
      status: 409,
      details: { reason: 'cloud_unreachable_confirm_local' },
    });
    const cancelled = await executeWithCloudFallback(
      { projectId: 'prj-cloud', handlerId: 'commit:run' },
      cancelInvoke,
      ({ cancel }) => cancel(),
    );
    expect(cancelled).toBeUndefined();
    expect(cancelInvoke).toHaveBeenCalledTimes(1);
  });

  // case: S-425.2
  it('prompts via CloudOutageFallbackHost on authClient.fetch /v1/execute 409 and ignores local-only 409s', async () => {
    const cloudOutageError = Object.assign(new Error('HTTP 409'), {
      status: 409,
      body: {
        ok: false,
        error: {
          code: 'KB_CONFIG_CONFLICT',
          message: 'Cloud unreachable — run locally?',
          details: { path: 'projects/p1/executionResidency/cloudFallback' },
        },
      },
    });
    const localOnlyError = Object.assign(new Error('HTTP 409'), {
      status: 409,
      body: {
        ok: false,
        error: {
          code: 'KB_CONFIG_CONFLICT',
          message: 'Remote execution refused for local-only project',
          details: { path: 'projects/p1/executionResidency' },
        },
      },
    });

    const mockFetch = vi
      .fn()
      .mockRejectedValueOnce(cloudOutageError)
      .mockResolvedValueOnce({ ok: true, executionId: 'exec-retried' })
      .mockRejectedValueOnce(localOnlyError);
    _setAuthClientForTesting({
      fetch: <T = unknown>(path: string, init?: RequestInit) => mockFetch(path, init) as Promise<T>,
    });

    render(<CloudOutageFallbackHost />);

    const callPromise = authClient.fetch('/v1/execute', {
      method: 'POST',
      body: JSON.stringify({ pluginId: '@kb-labs/commit' }),
    });

    await waitFor(() => {
      expect(screen.getByText('Cloud unreachable — run locally?')).toBeDefined();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Run locally' }));

    const result = await callPromise;
    expect(result).toEqual({ ok: true, executionId: 'exec-retried' });
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(mockFetch.mock.calls[1]?.[1]?.body))).toEqual({
      pluginId: '@kb-labs/commit',
      localFallbackConfirmed: true,
    });

    // A local-only 409 MUST reject directly without opening the outage modal
    await expect(
      authClient.fetch('/v1/execute', {
        method: 'POST',
        body: JSON.stringify({ pluginId: '@kb-labs/commit' }),
      }),
    ).rejects.toBe(localOnlyError);
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(screen.queryByText('Cloud unreachable — run locally?')).toBeNull();
  });

  // case: S-425.2
  it('intercepts direct window.fetch POST /api/v1/execute outage 409, retries on confirm, and restores fetch on unmount', async () => {
    const baseFetch = vi
      .fn<typeof window.fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: false,
            error: {
              code: 'KB_CONFIG_CONFLICT',
              message: 'Cloud unreachable — run locally?',
              details: { path: 'projects/p1/executionResidency/cloudFallback' },
            },
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, data: { ran: 'locally' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    const originalWindowFetch = window.fetch;
    window.fetch = baseFetch;

    try {
      const { unmount } = render(<CloudOutageFallbackHost />);

      const fetchPromise = window.fetch('/api/v1/execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pluginId: '@kb-labs/commit' }),
      });

      await waitFor(() => {
        expect(screen.getByText('Cloud unreachable — run locally?')).toBeDefined();
      });

      fireEvent.click(screen.getByRole('button', { name: 'Run locally' }));

      const finalResponse = await fetchPromise;
      expect(finalResponse.status).toBe(200);
      expect(await finalResponse.json()).toEqual({ ok: true, data: { ran: 'locally' } });
      expect(baseFetch).toHaveBeenCalledTimes(2);
      expect(JSON.parse(String(baseFetch.mock.calls[1]?.[1]?.body))).toEqual({
        pluginId: '@kb-labs/commit',
        localFallbackConfirmed: true,
      });

      unmount();
      expect(window.fetch).toBe(baseFetch);
    } finally {
      window.fetch = originalWindowFetch;
    }
  });

  // case: S-425.2
  it('opens the outage modal exactly once on Cancel using the real authClient', async () => {
    const baseFetch = vi.fn<typeof window.fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: false,
          error: {
            code: 'KB_CONFIG_CONFLICT',
            message: 'Cloud unreachable — run locally?',
            details: { path: 'projects/p1/executionResidency/cloudFallback' },
          },
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const originalWindowFetch = window.fetch;
    window.fetch = baseFetch;
    _setAuthClientForTesting(null);

    try {
      render(<CloudOutageFallbackHost />);

      const requestPromise = authClient.fetch('/v1/execute', {
        method: 'POST',
        body: JSON.stringify({ pluginId: '@kb-labs/commit', projectName: 'Alpha' }),
      });

      await waitFor(() => {
        expect(screen.getAllByText('Cloud unreachable — run locally?')).toHaveLength(1);
      });

      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

      await expect(requestPromise).rejects.toThrow('HTTP 409');
      // Give React a tick to verify the modal does NOT re-open from shared-client catch
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(screen.queryByText('Cloud unreachable — run locally?')).toBeNull();
      expect(baseFetch).toHaveBeenCalledTimes(1);
    } finally {
      window.fetch = originalWindowFetch;
    }
  });

  // case: S-425.2
  it('retries POST /api/v1/execute on Run locally and decodes NDJSON response via the real authClient', async () => {
    const ndjsonBody = [
      JSON.stringify({ type: 'execution:output', stream: 'stdout', data: 'running...\n' }),
      JSON.stringify({
        type: 'execution:done',
        exitCode: 0,
        metadata: {
          result: { committed: true },
          executionPlane: 'local-fallback',
        },
      }),
    ].join('\n');

    const baseFetch = vi
      .fn<typeof window.fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: false,
            error: {
              code: 'KB_CONFIG_CONFLICT',
              message: 'Cloud unreachable — run locally?',
              details: { path: 'projects/p1/executionResidency/cloudFallback' },
            },
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(ndjsonBody, {
          status: 200,
          headers: { 'Content-Type': 'application/x-ndjson' },
        }),
      );
    const originalWindowFetch = window.fetch;
    window.fetch = baseFetch;
    _setAuthClientForTesting(null);

    try {
      render(<CloudOutageFallbackHost />);

      const requestPromise = authClient.fetch('/v1/execute', {
        method: 'POST',
        body: JSON.stringify({ pluginId: '@kb-labs/commit', projectName: 'Alpha' }),
      });

      await waitFor(() => {
        expect(screen.getByText('Cloud unreachable — run locally?')).toBeDefined();
      });

      fireEvent.click(screen.getByRole('button', { name: 'Run locally' }));

      const result = await requestPromise;
      expect(result).toEqual({
        exitCode: 0,
        executionPlane: 'local-fallback',
        result: { committed: true },
        events: [
          { type: 'execution:output', stream: 'stdout', data: 'running...\n' },
          {
            type: 'execution:done',
            exitCode: 0,
            metadata: {
              result: { committed: true },
              executionPlane: 'local-fallback',
            },
          },
        ],
      });
      expect(baseFetch).toHaveBeenCalledTimes(2);
      expect(JSON.parse(String(baseFetch.mock.calls[1]?.[1]?.body))).toEqual({
        pluginId: '@kb-labs/commit',
        projectName: 'Alpha',
        localFallbackConfirmed: true,
      });
    } finally {
      window.fetch = originalWindowFetch;
    }
  });

  // case: S-425.2
  it('rejects empty, truncated, cancelled, and malformed NDJSON execution streams instead of resolving success', async () => {
    const originalWindowFetch = window.fetch;
    _setAuthClientForTesting(null);

    try {
      const scenarios: Array<{ label: string; body: string; expectedCode: string }> = [
        { label: 'empty stream', body: '', expectedCode: 'KB_RUNTIME_GATEWAY_PROTOCOL_FAILURE' },
        {
          label: 'truncated stream without execution:done',
          body: `${JSON.stringify({ type: 'execution:output', data: 'partial\n' })}\n`,
          expectedCode: 'KB_RUNTIME_GATEWAY_PROTOCOL_FAILURE',
        },
        {
          label: 'malformed JSON frame',
          body: '{"type":"execution:output"\n',
          expectedCode: 'KB_RUNTIME_GATEWAY_PROTOCOL_FAILURE',
        },
        {
          label: 'null frame',
          body: 'null\n',
          expectedCode: 'KB_RUNTIME_GATEWAY_PROTOCOL_FAILURE',
        },
        {
          label: 'execution:cancelled without execution:done',
          body: `${JSON.stringify({ type: 'execution:cancelled', reason: 'user' })}\n`,
          expectedCode: 'KB_RUNTIME_REQUEST_CANCELLED',
        },
        {
          label: 'execution:cancelled followed by execution:done exitCode 130',
          body: `${JSON.stringify({ type: 'execution:cancelled', reason: 'user' })}\n${JSON.stringify({ type: 'execution:done', exitCode: 130 })}\n`,
          expectedCode: 'KB_RUNTIME_REQUEST_CANCELLED',
        },
        {
          label: 'execution:done exitCode 0 followed by execution:cancelled',
          body: `${JSON.stringify({ type: 'execution:done', exitCode: 0 })}\n${JSON.stringify({ type: 'execution:cancelled', reason: 'late' })}\n`,
          expectedCode: 'KB_RUNTIME_REQUEST_CANCELLED',
        },
        {
          label: 'execution:done followed by trailing stdout frame',
          body: `${JSON.stringify({ type: 'execution:done', exitCode: 0 })}\n${JSON.stringify({ type: 'execution:output', data: 'trailing\n' })}\n`,
          expectedCode: 'KB_RUNTIME_GATEWAY_PROTOCOL_FAILURE',
        },
        {
          label: 'duplicate execution:done frames',
          body: `${JSON.stringify({ type: 'execution:done', exitCode: 0 })}\n${JSON.stringify({ type: 'execution:done', exitCode: 0 })}\n`,
          expectedCode: 'KB_RUNTIME_GATEWAY_PROTOCOL_FAILURE',
        },
      ];

      for (const scenario of scenarios) {
        window.fetch = vi.fn().mockResolvedValueOnce(
          new Response(scenario.body, {
            status: 200,
            headers: { 'Content-Type': 'application/x-ndjson' },
          }),
        );
        await expect(
          authClient.fetch('/v1/execute', {
            method: 'POST',
            body: JSON.stringify({ pluginId: '@kb-labs/commit' }),
          }),
          scenario.label,
        ).rejects.toMatchObject({ code: scenario.expectedCode });
      }
    } finally {
      window.fetch = originalWindowFetch;
    }
  });
});
