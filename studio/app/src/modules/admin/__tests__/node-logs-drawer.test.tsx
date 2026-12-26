/** @vitest-environment jsdom */
import * as React from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { NodeLogsDrawer } from '../node-logs-drawer';
import type { HostNodeRecord } from '../nodes-admin-page';

const mockFetch = vi.fn();

vi.mock('@/auth/shared-client', () => ({
  authClient: {
    fetch: (...args: unknown[]) => mockFetch(...args),
  },
}));

describe('NodeLogsDrawer', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  // case: S-421.4
  // case: S-421.6
  it('renders agent/execution logs and adaptive single-project jump link', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      data: {
        logs: [
          {
            id: '01LOG1',
            time: '2026-12-25T13:00:00.000Z',
            level: 'info',
            msg: 'Host agent connected to Gateway',
            logOrigin: 'host-agent',
            logKind: 'lifecycle',
            commitSeq: 10,
          },
          {
            id: '01LOG2',
            time: '2026-12-25T13:00:05.000Z',
            level: 'error',
            msg: 'Container exited with code 1',
            logOrigin: 'execution',
            logKind: 'execution',
            projectId: 'prj_demo',
            pluginId: '@kb-labs/commit',
            executionId: 'exec_99',
            commitSeq: 11,
          },
        ],
        total: 2,
        hasMore: false,
        accessibleProjects: [{ projectId: 'prj_demo' }],
      },
    });

    const node: HostNodeRecord = {
      hostId: 'host_mac01',
      name: 'macbook-pro-live-01',
      status: 'online',
      projectIds: ['prj_demo'],
    };

    function LocationProbe() {
      const loc = useLocation();
      return <div data-testid="nav-target">{`${loc.pathname}${loc.search}`}</div>;
    }

    render(
      <MemoryRouter initialEntries={['/admin/platform/nodes?nodeId=host_mac01&panel=logs']}>
        <Routes>
          <Route
            path="/admin/platform/nodes"
            element={
              <NodeLogsDrawer
                node={node}
                open
                projectNameById={new Map([['prj_demo', 'demo-cloud-app']])}
                onClose={() => {}}
              />
            }
          />
          <Route path="/observability/logs" element={<LocationProbe />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('Host agent connected to Gateway')).toBeTruthy();
      expect(screen.getByText('Container exited with code 1')).toBeTruthy();
    });

    fireEvent.click(screen.getAllByRole('button', { name: 'Details' })[0]!);
    expect(screen.getByText('Log record JSON')).toBeTruthy();

    const jumpBtn = screen.getByRole('button', { name: /Open demo-cloud-app logs/i });
    expect(jumpBtn.closest('a')).toBeNull();
    fireEvent.click(jumpBtn);
    await waitFor(() => {
      expect(screen.getByTestId('nav-target').textContent).toBe(
        '/observability/logs?projectId=prj_demo&nodeId=host_mac01',
      );
    });
  });

  // case: S-421.6
  it('disables project jump CTA when a shared-pool node has no accessible projects yet', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      data: {
        logs: [],
        total: 0,
        hasMore: false,
        accessibleProjects: [],
      },
    });

    const node: HostNodeRecord = {
      hostId: 'host_pool01',
      name: 'shared-pool-worker',
      status: 'offline',
      projectIds: [],
    };

    render(
      <MemoryRouter>
        <NodeLogsDrawer node={node} open projectNameById={new Map()} onClose={() => {}} />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('No events yet')).toBeTruthy();
    });
    const disabledBtn = screen.getByRole('button', { name: /Open project logs/i });
    expect((disabledBtn as HTMLButtonElement).disabled).toBe(true);
  });
});
