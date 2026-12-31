/** @vitest-environment jsdom */
import * as React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { UIMessage } from '@kb-labs/studio-ui-kit';
import type { ExecutionWorkersSnapshotPayload } from '@kb-labs/core-contracts';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { AuthContext, type AuthState } from '@/auth/auth-provider';
import { _setAuthClientForTesting } from '@/auth/shared-client';
import { LocalWorkersPanel } from '../local-workers-panel';
import { NodesAdminPage } from '../nodes-admin-page';

function makeSnapshot(overrides: Partial<ExecutionWorkersSnapshotPayload> = {}): ExecutionWorkersSnapshotPayload {
  return {
    schema: 'kb.execution.workers/1',
    ts: '2026-12-30T00:00:00.000Z',
    projectId: 'prj-alpha',
    runtimeState: 'ready',
    runtimeGeneration: 'gen-42',
    mode: 'worker-pool',
    healthy: true,
    summary: {
      total: 2,
      idle: 1,
      busy: 1,
      draining: 0,
      starting: 0,
      stopped: 0,
      queued: 0,
      treeUnverified: 0,
      workersRecycled: 1,
      workerCrashes: 0,
      acquireTimeouts: 0,
      queueFullRejections: 0,
    },
    limits: {
      min: 2,
      max: 8,
      maxRequestsPerWorker: 1000,
      maxUptimeMsPerWorker: 1_800_000,
      maxQueueSize: 100,
      acquireTimeoutMs: 5_000,
      healthCheckIntervalMs: 10_000,
    },
    stats: {
      totalExecutions: 12,
      successCount: 12,
      errorCount: 0,
      avgExecutionTimeMs: 38,
      p95ExecutionTimeMs: 80,
    },
    lastStartFailure: null,
    workers: [
      {
        id: 'worker_idle_1',
        state: 'idle',
        pid: 1001,
        healthy: true,
        createdAt: Date.now() - 10_000,
        uptimeMs: 10_000,
        requestCount: 4,
      },
      {
        id: 'worker_busy_1',
        state: 'busy',
        pid: 1002,
        healthy: true,
        createdAt: Date.now() - 10_000,
        uptimeMs: 10_000,
        requestCount: 8,
      },
    ],
    ...overrides,
  };
}

describe('Execution & Nodes Local Workers tab (S-476.6)', () => {
  afterEach(() => {
    _setAuthClientForTesting(null);
    vi.restoreAllMocks();
  });

  // case: S-476.6
  it('renders 3 tabs, read-only limits with Configuration link, no min/max inputs, and disables Recycle on busy workers', async () => {
    const mockFetch = vi.fn(async (path: string, init?: RequestInit): Promise<unknown> => {
      if (path === '/hosts') {return { hosts: [] };}
      if (path === '/hosts/onboarding') {return {};}
      if (path === '/v1/projects/prj-alpha/rest/execution/workers' && (!init?.method || init.method === 'GET')) {
        return { ok: true, data: makeSnapshot() };
      }
      if (path === '/v1/projects/prj-alpha/rest/execution/workers/worker_idle_1/recycle' && init?.method === 'POST') {
        return { ok: true, data: { workerId: 'worker_idle_1', state: 'draining', runtimeGeneration: 'gen-42' } };
      }
      return {};
    });
    _setAuthClientForTesting({
      fetch: <T = unknown>(path: string, init?: RequestInit) => mockFetch(path, init) as Promise<T>,
    });

    const { container } = render(
      <MemoryRouter initialEntries={['/admin/platform/nodes?tab=workers']}>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <Routes>
            <Route
              path="/admin/platform/nodes"
              element={<NodesAdminPage projects={[{ id: 'prj-alpha', name: 'Alpha' }]} />}
            />
          </Routes>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(screen.getByRole('tab', { name: 'Local Workers' })).toBeDefined();
    expect(screen.getByRole('tab', { name: 'Remote Nodes' })).toBeDefined();
    expect(screen.getByRole('tab', { name: 'Routing & Policy' })).toBeDefined();

    await waitFor(() => {
      expect(screen.getByText('worker_idle_1')).toBeDefined();
      expect(screen.getByText('worker_busy_1')).toBeDefined();
    });

    // Read-only limits and Configuration link; zero editable number inputs for min/max sizing.
    expect(screen.getByText(/Pool size: 2–8/)).toBeDefined();
    const configLink = screen.getByRole('link', { name: 'Open Configuration' });
    expect(configLink.getAttribute('href')).toBe('/admin/platform/configuration');
    expect(container.querySelectorAll('input[type="number"]').length).toBe(0);

    // Idle worker Recycle enabled; busy worker Recycle disabled.
    const recycleButtons = screen.getAllByRole('button', { name: 'Recycle' });
    expect(recycleButtons).toHaveLength(2);
    expect((recycleButtons[0] as HTMLButtonElement).disabled).toBe(false);
    expect((recycleButtons[1] as HTMLButtonElement).disabled).toBe(true);

    // Clicking Recycle sends runtimeGeneration in both body and header.
    fireEvent.click(recycleButtons[0]!);
    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith(
        '/v1/projects/prj-alpha/rest/execution/workers/worker_idle_1/recycle',
        {
          method: 'POST',
          headers: { 'x-kb-runtime-generation': 'gen-42' },
          body: JSON.stringify({ runtimeGeneration: 'gen-42' }),
        },
      );
    });
    // Recycle button must clear its loading/disabled state after loadSnapshot refreshes.
    await waitFor(() => {
      expect((screen.getAllByRole('button', { name: 'Recycle' })[0] as HTMLButtonElement).disabled).toBe(false);
    });
  });

  // case: S-476.6
  it('shows stopped state CTA and handles 409 conflict by refreshing latest snapshot', async () => {
    const warnSpy = vi.spyOn(UIMessage, 'warning').mockImplementation(() => ({}) as ReturnType<typeof UIMessage.warning>);
    let getCount = 0;
    const mockFetch = vi.fn(async (path: string, init?: RequestInit): Promise<unknown> => {
      if (path === '/hosts') {return { hosts: [] };}
      if (path === '/hosts/onboarding') {return {};}
      if (path === '/v1/projects/prj-alpha/rest/execution/workers' && (!init?.method || init.method === 'GET')) {
        getCount += 1;
        if (getCount === 1) {
          return { ok: true, data: makeSnapshot() };
        }
        return {
          ok: true,
          data: makeSnapshot({
            runtimeState: 'stopped',
            runtimeGeneration: null,
            mode: 'unavailable',
            workers: [],
            limits: null,
            stats: null,
          }),
        };
      }
      if (path === '/v1/projects/prj-alpha/rest/execution/workers/worker_idle_1/recycle' && init?.method === 'POST') {
        const err = new Error('Runtime generation changed since this snapshot was loaded.');
        Object.assign(err, { status: 409 });
        throw err;
      }
      return {};
    });
    _setAuthClientForTesting({
      fetch: <T = unknown>(path: string, init?: RequestInit) => mockFetch(path, init) as Promise<T>,
    });

    render(
      <MemoryRouter initialEntries={['/admin/platform/nodes?tab=workers']}>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <Routes>
            <Route
              path="/admin/platform/nodes"
              element={<NodesAdminPage projects={[{ id: 'prj-alpha', name: 'Alpha' }]} />}
            />
          </Routes>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('worker_idle_1')).toBeDefined();
    });

    fireEvent.click(screen.getAllByRole('button', { name: 'Recycle' })[0]!);
    await waitFor(() => {
      expect(warnSpy).toHaveBeenCalled();
      expect(screen.getByText('Project runtime is not running')).toBeDefined();
    });
    expect(getCount).toBe(2);
    // Actions must not remain stuck loading/disabled after the conflict reload.
    for (const btn of screen.getAllByRole('button', { name: 'Warm up' })) {
      expect((btn as HTMLButtonElement).disabled).toBe(false);
    }
  });

  // case: S-476.6
  it('clears Warm up loading state after a 409 conflict reload and allows retry with refreshed generation', async () => {
    const warnSpy = vi.spyOn(UIMessage, 'warning').mockImplementation(() => ({}) as ReturnType<typeof UIMessage.warning>);
    let getCount = 0;
    const warmBodies: string[] = [];
    const mockFetch = vi.fn(async (path: string, init?: RequestInit): Promise<unknown> => {
      if (path === '/v1/projects/prj-alpha/rest/execution/workers' && (!init?.method || init.method === 'GET')) {
        getCount += 1;
        return { ok: true, data: makeSnapshot({ runtimeGeneration: getCount === 1 ? 'gen-1' : 'gen-2' }) };
      }
      if (path === '/v1/projects/prj-alpha/rest/execution/workers/warm' && init?.method === 'POST') {
        warmBodies.push(String(init.body ?? ''));
        if (warmBodies.length === 1) {
          const err = new Error('Runtime generation changed since this snapshot was loaded.');
          Object.assign(err, { status: 409 });
          throw err;
        }
        return { ok: true, data: makeSnapshot({ runtimeGeneration: 'gen-2' }) };
      }
      return {};
    });
    _setAuthClientForTesting({
      fetch: <T = unknown>(path: string, init?: RequestInit) => mockFetch(path, init) as Promise<T>,
    });

    render(
      <MemoryRouter>
        <LocalWorkersPanel projects={[{ id: 'prj-alpha', name: 'Alpha' }]} />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('worker_idle_1')).toBeDefined();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Warm up' }));
    await waitFor(() => {
      expect(warnSpy).toHaveBeenCalled();
      expect(getCount).toBe(2);
    });
    // Retry must succeed with refreshed gen-2 (proves loading state truly cleared, not just .disabled).
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Warm up' }).className).not.toContain('loading');
    });
    fireEvent.click(screen.getByRole('button', { name: 'Warm up' }));
    await waitFor(() => {
      expect(warmBodies).toEqual([
        JSON.stringify({ runtimeGeneration: 'gen-1' }),
        JSON.stringify({ runtimeGeneration: 'gen-2' }),
      ]);
    });
  });

  // case: S-476.6
  it('ignores out-of-order project-switch responses so stale snapshots never overwrite active project', async () => {
    let resolveAlpha!: (val: unknown) => void;
    const alphaPromise = new Promise((resolve) => { resolveAlpha = resolve; });
    const mockFetch = vi.fn(async (path: string): Promise<unknown> => {
      if (path === '/v1/projects/prj-alpha/rest/execution/workers') {return alphaPromise;}
      if (path === '/v1/projects/prj-beta/rest/execution/workers') {
        return {
          ok: true,
          data: makeSnapshot({
            projectId: 'prj-beta',
            runtimeGeneration: 'gen-beta',
            workers: [
              { id: 'worker_beta_1', state: 'idle', pid: 2001, healthy: true, createdAt: Date.now(), uptimeMs: 1_000, requestCount: 1 },
            ],
          }),
        };
      }
      return {};
    });
    _setAuthClientForTesting({
      fetch: <T = unknown>(path: string) => mockFetch(path) as Promise<T>,
    });

    render(
      <MemoryRouter>
        <LocalWorkersPanel
          projects={[{ id: 'prj-alpha', name: 'Alpha' }, { id: 'prj-beta', name: 'Beta' }]}
          initialProjectId="prj-alpha"
        />
      </MemoryRouter>,
    );

    // Switch to Beta while Alpha is still in flight.
    const combo = screen.getByRole('combobox', { name: 'Select project' });
    fireEvent.mouseDown(combo);
    fireEvent.click(await screen.findByText('Beta'));
    await waitFor(() => {
      expect(screen.getByText('worker_beta_1')).toBeDefined();
    });

    // Resolve Alpha late; Beta must remain displayed.
    resolveAlpha({
      ok: true,
      data: makeSnapshot({
        projectId: 'prj-alpha',
        runtimeGeneration: 'gen-alpha',
        workers: [
          { id: 'worker_alpha_stale', state: 'idle', pid: 1001, healthy: true, createdAt: Date.now(), uptimeMs: 1_000, requestCount: 1 },
        ],
      }),
    });
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect(screen.getByText('worker_beta_1')).toBeDefined();
    expect(screen.queryByText('worker_alpha_stale')).toBeNull();
  });

  // case: S-476.6
  it('disables Warm up and Recycle for read-only admins lacking platform-settings:write', async () => {
    const mockFetch = vi.fn(async (path: string): Promise<unknown> => {
      if (path === '/v1/projects/prj-alpha/rest/execution/workers') {
        return { ok: true, data: makeSnapshot() };
      }
      return {};
    });
    _setAuthClientForTesting({
      fetch: <T = unknown>(path: string) => mockFetch(path) as Promise<T>,
    });

    const readOnlyAuth: AuthState = {
      status: 'authenticated',
      user: { userId: 'u-ro', email: 'ro@kb.local', tenantId: 't-1' },
      permissions: new Set([PERMISSIONS.PLATFORM_SETTINGS_READ]),
      login: vi.fn(),
      logout: vi.fn(),
    };

    render(
      <MemoryRouter>
        <AuthContext.Provider value={readOnlyAuth}>
          <LocalWorkersPanel projects={[{ id: 'prj-alpha', name: 'Alpha' }]} />
        </AuthContext.Provider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('worker_idle_1')).toBeDefined();
    });
    expect(screen.getByText(/Requires platform-settings:write permission/i)).toBeDefined();
    expect((screen.getByRole('button', { name: 'Warm up' }) as HTMLButtonElement).disabled).toBe(true);
    for (const btn of screen.getAllByRole('button', { name: 'Recycle' })) {
      expect((btn as HTMLButtonElement).disabled).toBe(true);
    }
    expect((screen.getByRole('button', { name: 'Refresh' }) as HTMLButtonElement).disabled).toBe(false);
  });

  // case: S-476.6
  it('shows honest transitional health during recycle, polls silently until replacement is idle, and tags the new worker', async () => {
    const successSpy = vi.spyOn(UIMessage, 'success').mockImplementation(() => ({}) as ReturnType<typeof UIMessage.success>);
    let pollStep = 0;
    const mockFetch = vi.fn(async (path: string, init?: RequestInit): Promise<unknown> => {
      if (path === '/v1/projects/prj-alpha/rest/execution/workers' && (!init?.method || init.method === 'GET')) {
        pollStep += 1;
        if (pollStep === 1) {
          return {
            ok: true,
            data: makeSnapshot({
              workers: [
                { id: 'worker_old', state: 'idle', pid: 1001, healthy: true, createdAt: Date.now() - 60_000, uptimeMs: 60_000, requestCount: 5 },
                { id: 'worker_draining_init', state: 'draining', pid: 1002, healthy: false, createdAt: Date.now() - 30_000, uptimeMs: 30_000, requestCount: 2 },
              ],
            }),
          };
        }
        if (pollStep === 2) {
          return {
            ok: true,
            data: makeSnapshot({
              workers: [
                { id: 'worker_old', state: 'draining', pid: 1001, healthy: false, createdAt: Date.now() - 60_000, uptimeMs: 60_000, requestCount: 5 },
                { id: 'worker_draining_init', state: 'idle', pid: 1002, healthy: true, createdAt: Date.now() - 30_000, uptimeMs: 30_000, requestCount: 2 },
              ],
            }),
          };
        }
        if (pollStep === 3) {
          return {
            ok: true,
            data: makeSnapshot({
              workers: [
                { id: 'worker_draining_init', state: 'idle', pid: 1002, healthy: true, createdAt: Date.now() - 30_000, uptimeMs: 30_000, requestCount: 2 },
                { id: 'worker_fresh', state: 'starting', pid: 1003, healthy: false, createdAt: Date.now(), uptimeMs: 200, requestCount: 0 },
              ],
            }),
          };
        }
        return {
          ok: true,
          data: makeSnapshot({
            workers: [
              { id: 'worker_draining_init', state: 'idle', pid: 1002, healthy: true, createdAt: Date.now() - 30_000, uptimeMs: 30_000, requestCount: 2 },
              { id: 'worker_fresh', state: 'idle', pid: 1003, healthy: true, createdAt: Date.now(), uptimeMs: 1_000, requestCount: 0 },
            ],
          }),
        };
      }
      if (path === '/v1/projects/prj-alpha/rest/execution/workers/worker_old/recycle' && init?.method === 'POST') {
        return { ok: true, data: { workerId: 'worker_old', state: 'draining', runtimeGeneration: 'gen-42' } };
      }
      return {};
    });
    _setAuthClientForTesting({
      fetch: <T = unknown>(path: string, init?: RequestInit) => mockFetch(path, init) as Promise<T>,
    });

    render(
      <MemoryRouter>
        <LocalWorkersPanel projects={[{ id: 'prj-alpha', name: 'Alpha' }]} />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('worker_old')).toBeDefined();
    });

    // Draining worker must show transitional health ("Restarting"), never "Degraded".
    expect(screen.getByText('Restarting')).toBeDefined();
    expect(screen.queryByText('Degraded')).toBeNull();

    // Recycle worker_old and verify silent polling resolves replacement worker_fresh with "New" badge.
    fireEvent.click(screen.getAllByRole('button', { name: 'Recycle' })[0]!);

    await waitFor(() => {
      expect(screen.getByText('worker_fresh')).toBeDefined();
      expect(screen.getByText('New')).toBeDefined();
    }, { timeout: 5000 });

    expect(successSpy).toHaveBeenCalledWith('Worker restarted and ready');
    expect(screen.queryByText('worker_old')).toBeNull();

    // Polling should stop once replacement reaches idle.
    const countAfterReady = pollStep;
    await new Promise((resolve) => { setTimeout(resolve, 900); });
    expect(pollStep).toBe(countAfterReady);
  });
});
