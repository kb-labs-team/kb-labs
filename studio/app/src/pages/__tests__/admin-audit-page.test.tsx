/**
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import * as React from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { AdminAuditLogsResponse, LogRecord } from '@kb-labs/studio-data-client';
import { AuthContext, type AuthState } from '../../auth/auth-provider';
import { _setAuthClientForTesting } from '../../auth/shared-client';
import type { AuthHttpClient } from '../../auth/http-client';
import { AdminAuditPage } from '../admin-audit-page';

const mockQueryAdminLogs = vi.fn();
const mockExportAdminLogs = vi.fn();
const mockGetAdminLogRelated = vi.fn();
const MOCK_DATA_SOURCES = {
  observability: {
    queryAdminLogs: mockQueryAdminLogs,
    exportAdminLogs: mockExportAdminLogs,
    getAdminLogRelated: mockGetAdminLogRelated,
  },
};

vi.mock('../../providers/data-sources-provider', () => ({
  useDataSources: () => MOCK_DATA_SOURCES,
}));

beforeEach(() => {
  mockQueryAdminLogs.mockReset();
  mockExportAdminLogs.mockReset();
  mockGetAdminLogRelated.mockReset();
  vi.stubGlobal(
    'matchMedia',
    vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
  _setAuthClientForTesting({
    fetch: vi.fn().mockResolvedValue({ users: [{ userId: 'u-vasya', displayName: 'Vasya Dev', email: 'vasya@test' }] }),
  } as unknown as AuthHttpClient);
});

afterEach(() => {
  _setAuthClientForTesting(null);
  vi.unstubAllGlobals();
});

const SAMPLE_LOG: LogRecord = {
  id: 'ev-1',
  eventId: 'ev-1',
  time: '2026-12-30T10:00:00.000Z',
  timestamp: Date.parse('2026-12-30T10:00:00.000Z'),
  level: 'info',
  msg: 'rbac.role.updated',
  origin: 'platform',
  event: 'rbac.role.updated',
  outcome: 'success',
  actorId: 'u-admin',
  actorType: 'user',
  actorLabel: 'Alice Admin',
  targetType: 'role',
  targetId: 'qa-observer',
  targetLabel: 'QA Observer',
  details: { diff: { added: ['plugins:read'], removed: ['workflows:write'] } },
};

function renderPage(auth: AuthState, initialEntry = '/admin/audit') {
  return render(
    <AuthContext.Provider value={auth}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
          <Route path="/admin/audit" element={<AdminAuditPage />} />
        </Routes>
      </MemoryRouter>
    </AuthContext.Provider>,
  );
}

const SECURED_AUDIT_AND_LOGS_AUTH: AuthState = {
  status: 'authenticated',
  user: { userId: 'u-admin', email: 'admin@test', tenantId: 't-1' },
  permissions: new Set(['audit:read', 'logs:read', 'users:read']),
  login: vi.fn(),
  logout: vi.fn(),
};

describe('AdminAuditPage (/admin/audit)', () => {
  it('renders audit rows, opens inspector drawer with RBAC diff, and loads correlated logs when logs:read is granted', async () => {
    const response: AdminAuditLogsResponse = {
      logs: [SAMPLE_LOG],
      hasMore: false,
      mode: 'secured',
      degraded: false,
    };
    mockQueryAdminLogs.mockResolvedValue(response);
    mockGetAdminLogRelated.mockResolvedValue({
      logs: [{ id: 'tech-1', time: '2026-12-30T10:00:00.100Z', level: 'debug', msg: 'db transaction committed' }],
      total: 1,
    });

    renderPage(SECURED_AUDIT_AND_LOGS_AUTH);

    await waitFor(() => {
      expect(screen.getAllByText('Alice Admin').length).toBeGreaterThan(0);
    });
    expect(screen.getAllByText('QA Observer').length).toBeGreaterThan(0);

    fireEvent.click(screen.getAllByTestId('audit-row')[0]!);

    await waitFor(() => {
      expect(screen.getByText('+ plugins:read')).toBeTruthy();
      expect(screen.getByText('− workflows:write')).toBeTruthy();
      expect(screen.getByText('db transaction committed')).toBeTruthy();
    });
    expect(mockGetAdminLogRelated).toHaveBeenCalledWith('ev-1');
  });

  it('renders long unspaced JSON correlated technical logs inside the wrapping container', async () => {
    const longJson =
      '{"origin":"platform","event":"plugin.rest.invoked","outcome":"failure","actorId":"113c7535-4908-459c-86ef-4492849cedae","actorType":"user","executorType":"plugin","executorId":"@kb-labs/agents","tenantId":"acme","projectId":"prj_55cdc6cdb078135b","pluginId":"@kb-labs/agents","targetType":"plugin-route","targetId":"POST /run","requestId":"exec_32728_1798817073923_0bd427a8","traceId":"exec_32728_1798817073923_0bd427a8_extra_unspaced_segment"}';

    mockQueryAdminLogs.mockResolvedValue({
      logs: [SAMPLE_LOG],
      hasMore: false,
      mode: 'secured',
      degraded: false,
    });
    mockGetAdminLogRelated.mockResolvedValue({
      logs: [{ id: 'tech-long', time: '2026-12-30T10:00:00.200Z', level: 'warn', msg: longJson }],
      total: 1,
    });

    renderPage(SECURED_AUDIT_AND_LOGS_AUTH, '/admin/audit?eventId=ev-1');

    const msgEl = await screen.findByTestId('audit-related-log-message');
    expect(msgEl.textContent).toBe(longJson);
    expect(msgEl.className).toMatch(/relatedMessage/);
  });

  it('does not fetch correlated technical logs when caller lacks logs:read', async () => {
    mockQueryAdminLogs.mockResolvedValue({
      logs: [SAMPLE_LOG],
      hasMore: false,
      mode: 'secured',
      degraded: false,
    });

    const auditOnlyAuth: AuthState = {
      ...SECURED_AUDIT_AND_LOGS_AUTH,
      permissions: new Set(['audit:read']),
    };

    renderPage(auditOnlyAuth, '/admin/audit?eventId=ev-1');

    await waitFor(() => {
      expect(screen.getByText(/Technical logs require the logs:read permission/i)).toBeTruthy();
    });
    expect(mockGetAdminLogRelated).not.toHaveBeenCalled();
  });

  it('shows local-mode banner and explicit truncation notice on Export JSON', async () => {
    mockQueryAdminLogs.mockResolvedValue({
      logs: [SAMPLE_LOG],
      hasMore: false,
      mode: 'local',
      degraded: false,
    });
    mockExportAdminLogs.mockResolvedValue({
      logs: [SAMPLE_LOG],
      truncated: true,
      limit: 10000,
      exportedAt: '2026-12-30T10:05:00.000Z',
      mode: 'local',
      degraded: false,
    });
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn().mockReturnValue('blob:mock');
    URL.revokeObjectURL = vi.fn();

    try {
      const localAuth: AuthState = {
        ...SECURED_AUDIT_AND_LOGS_AUTH,
        user: { userId: 'local-admin', email: 'local@kb', namespaceId: 'local', tenantId: 'local' },
        permissions: new Set(['*']),
      };
      renderPage(localAuth);

      await waitFor(() => {
        expect(screen.getByText(/Local mode/i)).toBeTruthy();
      });

      fireEvent.click(screen.getByRole('button', { name: /Export JSON/i }));

      await waitFor(() => {
        expect(screen.getByText(/Export capped at 10000 records/i)).toBeTruthy();
      });
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it('applies Denials preset filter to queryAdminLogs', async () => {
    mockQueryAdminLogs.mockResolvedValue({
      logs: [],
      hasMore: false,
      mode: 'secured',
      degraded: false,
    });

    renderPage(SECURED_AUDIT_AND_LOGS_AUTH);
    await waitFor(() => expect(mockQueryAdminLogs).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('tab', { name: 'Denials' }));

    await waitFor(() => {
      expect(mockQueryAdminLogs).toHaveBeenLastCalledWith(
        expect.objectContaining({ origin: 'platform', outcome: 'denied' }),
      );
    });
  });

  it('loads actor directory via authClient.fetch and resolves missing actorLabel from directory', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      users: [{ userId: 'u-vasya', displayName: 'Vasya Dev', email: 'vasya@test' }],
    });
    _setAuthClientForTesting({ fetch: fetchMock } as unknown as AuthHttpClient);
    mockQueryAdminLogs.mockResolvedValue({
      logs: [{
        ...SAMPLE_LOG,
        id: 'ev-vasya',
        eventId: 'ev-vasya',
        actorId: 'u-vasya',
        actorLabel: undefined,
        event: 'rbac.migration.owner_promoted',
      }],
      hasMore: false,
      mode: 'secured',
      degraded: false,
    });

    renderPage(SECURED_AUDIT_AND_LOGS_AUTH);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/auth/users', undefined);
      expect(screen.getAllByText('Vasya Dev').length).toBeGreaterThan(0);
      expect(screen.getAllByTestId('audit-row')[0]?.textContent).toContain('rbac.migration.owner_promoted');
    });
  });
});
