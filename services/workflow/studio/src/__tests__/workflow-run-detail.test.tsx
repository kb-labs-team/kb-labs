// @vitest-environment jsdom
import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { WorkflowRun } from '@kb-labs/workflow-contracts';

const mocks = vi.hoisted(() => {
  class MockStudioApiError extends Error {
    readonly status: number;
    constructor(options: { status: number; message: string }) {
      super(options.message);
      this.name = 'StudioApiError';
      this.status = options.status;
    }
  }
  return {
    MockStudioApiError,
    useData: vi.fn(),
    useMutateData: vi.fn(),
    useSSE: vi.fn(),
    params: { runId: 'a44ca89e' },
  };
});

vi.mock('react-router-dom', () => ({
  useParams: () => mocks.params,
  useLocation: () => ({ state: null, search: '' }),
  Link: ({ to, children, ...rest }: { to: string; children?: React.ReactNode }) =>
    React.createElement('a', { href: to, ...rest }, children),
}));

vi.mock('@kb-labs/sdk/studio', () => ({
  StudioApiError: mocks.MockStudioApiError,
  useData: mocks.useData,
  useMutateData: mocks.useMutateData,
  useSSE: mocks.useSSE,
  useShellBack: vi.fn(),
  useProjectScope: () => 'proj_test',
  useFormatters: () => ({
    locale: 'en',
    formatDate: (value?: string | number | Date | null) => (value ? String(value) : '—'),
  }),
  usePluginI18n: () => ({
    locale: 'en',
    t: (_key: string, params?: Record<string, string | number>, fallback?: string) => {
      if (!fallback) { return _key; }
      return Object.entries(params ?? {}).reduce(
        (acc, [k, v]) => acc.replaceAll(`{${k}}`, String(v)),
        fallback,
      );
    },
  }),
  UIPage: ({ children }: { children?: React.ReactNode }) => React.createElement('main', null, children),
  UIPageSection: ({ children }: { children?: React.ReactNode }) => React.createElement('section', null, children),
  UIDrawer: ({ open, children, title }: { open: boolean; children?: React.ReactNode; title?: string }) =>
    open ? React.createElement('aside', { role: 'dialog', 'aria-label': title }, children) : null,
  UIButton: ({ children, onClick }: { children?: React.ReactNode; onClick?: () => void }) =>
    React.createElement('button', { type: 'button', onClick }, children),
  UIEmptyState: ({ description }: { description?: React.ReactNode }) =>
    React.createElement('div', { 'data-empty': 'true' }, description),
  UIProgress: () => React.createElement('div', { role: 'progressbar' }),
  UITypographyText: ({ children }: { children?: React.ReactNode }) => React.createElement('span', null, children),
  UISkeletonText: () => React.createElement('span', { 'data-skeleton': 'true' }),
  UITitle: ({ children }: { children?: React.ReactNode }) => React.createElement('h2', null, children),
  UIAlert: ({ message, description, action }: { message: React.ReactNode; description?: React.ReactNode; action?: React.ReactNode }) =>
    React.createElement('div', { role: 'alert' }, message, description, action),
  UIList: () => null,
  UIListItem: ({ children }: { children?: React.ReactNode }) => React.createElement('div', null, children),
  UIAccordion: () => null,
  UITabs: ({ items }: { items: Array<{ key: string; label: string; children: React.ReactNode }> }) =>
    React.createElement('div', null, items.map((item) => React.createElement('div', { key: item.key }, item.children))),
  UIJsonViewer: () => null,
  UIBadge: ({ children }: { children?: React.ReactNode }) => React.createElement('span', null, children),
  UIKeyValueList: ({ items }: { items: Array<{ key: string; label: string; value: React.ReactNode; copyText?: string; hidden?: boolean }> }) =>
    React.createElement(
      'dl',
      null,
      items
        .filter((item) => !item.hidden)
        .map((item) =>
          React.createElement(
            'div',
            { key: item.key },
            React.createElement('dt', null, item.label),
            React.createElement(
              'dd',
              null,
              item.value,
              item.copyText
                ? React.createElement('button', { type: 'button', 'aria-label': `Copy ${item.label}` }, 'Copy')
                : null,
            ),
          ),
        ),
    ),
}));

vi.mock('../components/ApprovalModal', () => ({ ApprovalModal: () => null }));
vi.mock('../components/pipeline/PipelineView', () => ({ PipelineView: () => null }));
vi.mock('../components/dashboard/DashboardView', () => ({
  DashboardView: ({ run }: { run: WorkflowRun }) => React.createElement('div', { 'data-testid': 'dashboard-run-id' }, run.id),
}));
vi.mock('../components/graph/GraphView', () => ({ GraphView: () => null }));
vi.mock('../components/shared/ViewModeSelector', () => ({ ViewModeSelector: () => null }));
vi.mock('../components/artifacts/RunArtifacts', () => ({ RunArtifacts: () => null }));

import WorkflowRunDetail, { RunInputs } from '../pages/WorkflowRunDetail.js';

const CANONICAL_RUN_ID = 'a44ca89e-9812-446d-aa0c-d7c05201f409';

function makeRun(overrides?: Partial<WorkflowRun> & { workflowId?: string }): WorkflowRun & { workflowId?: string } {
  return {
    id: CANONICAL_RUN_ID,
    tenantId: 'default',
    name: 'Release Pipeline',
    workflowId: 'release-pipeline-id',
    version: '1.2.3',
    status: 'success',
    eventSequence: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    queuedAt: '2026-01-01T00:00:00.000Z',
    startedAt: '2026-01-01T00:00:01.000Z',
    finishedAt: '2026-01-01T00:00:05.000Z',
    durationMs: 4000,
    trigger: { type: 'manual', actor: 'alice' },
    jobs: [],
    ...overrides,
  };
}

function textContent(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') { return String(node); }
  if (Array.isArray(node)) { return node.map(textContent).join(' '); }
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) { return textContent(node.props.children); }
  return '';
}

describe('WorkflowRunDetail submitted inputs', () => {
  // case: S-022.3
  it('renders submitted input names and values', () => {
    const element = RunInputs({ inputs: { name: 'Ada' } });
    expect(textContent(element)).toContain('name: Ada');
  });
});

describe('WorkflowRunDetail snapshot validation, errors, and links', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.params = { runId: 'a44ca89e' };
    mocks.useMutateData.mockReturnValue({ isLoading: false, mutate: vi.fn(), mutateAsync: vi.fn(), error: null });
    mocks.useSSE.mockReturnValue({ events: [], error: null, connectionStatus: 'closed' });
  });

  afterEach(() => {
    cleanup();
  });

  it('accepts a canonical full run ID when navigated via a short ID prefix and links by workflowId', () => {
    mocks.useData.mockReturnValue({
      data: { run: makeRun() },
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    });
    render(<WorkflowRunDetail />);
    expect(screen.getByTestId('dashboard-run-id').textContent).toBe(CANONICAL_RUN_ID);

    fireEvent.click(screen.getByRole('button', { name: 'Details' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain(CANONICAL_RUN_ID);

    const defLink = screen.getByRole('link', { name: /Release Pipeline · v1\.2\.3/ });
    expect(defLink.getAttribute('href')).toBe('/p/workflows/definitions/release-pipeline-id');
  });

  it('renders an explicit error alert instead of an infinite skeleton for malformed payloads', () => {
    const refetch = vi.fn();
    mocks.useData.mockReturnValue({
      data: { run: { id: CANONICAL_RUN_ID, status: 'success', jobs: 'not-an-array' } },
      isLoading: false,
      error: null,
      refetch,
    });
    render(<WorkflowRunDetail />);
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Received an invalid workflow run response');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed nested jobs and steps instead of crashing on job.steps.find', () => {
    mocks.params = { runId: 'abc123' };
    mocks.useData.mockReturnValue({
      data: { id: 'abc123', status: 'running', jobs: [{}] },
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    });
    const { rerender } = render(<WorkflowRunDetail />);
    expect(screen.getByRole('alert').textContent).toContain('Received an invalid workflow run response');

    mocks.useData.mockReturnValue({
      data: {
        run: {
          id: 'abc123',
          name: 'Release Pipeline',
          status: 'running',
          jobs: [{ id: 'j1', jobName: 'build', status: 'running', steps: [{}] }],
        },
      },
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    });
    rerender(<WorkflowRunDetail />);
    expect(screen.getByRole('alert').textContent).toContain('Received an invalid workflow run response');
  });

  it('rejects non-canonical status values instead of rendering invalid runs', () => {
    mocks.params = { runId: 'abc123' };
    mocks.useData.mockReturnValue({
      data: { id: 'abc123', name: 'build', status: 'not-a-run-state', jobs: [] },
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    });
    render(<WorkflowRunDetail />);
    expect(screen.getByRole('alert').textContent).toContain('Received an invalid workflow run response');
    expect(screen.queryByTestId('dashboard-run-id')).toBeNull();
  });

  it('enforces backend short-ID resolution rules (<= 8 chars without hyphen)', () => {
    mocks.params = { runId: 'a44ca89e-9812' };
    mocks.useData.mockReturnValue({
      data: { run: makeRun() },
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    });
    render(<WorkflowRunDetail />);
    expect(screen.getByRole('alert').textContent).toContain('Received an invalid workflow run response');
    expect(screen.queryByTestId('dashboard-run-id')).toBeNull();
  });

  it('distinguishes StudioApiError 404 from 500 server errors', () => {
    mocks.useData.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new mocks.MockStudioApiError({ status: 404, message: 'Missing' }),
      refetch: vi.fn(),
    });
    const { rerender } = render(<WorkflowRunDetail />);
    expect(screen.getByText('Workflow run not found.')).toBeTruthy();

    mocks.useData.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new mocks.MockStudioApiError({ status: 500, message: 'Request failed for 404abc' }),
      refetch: vi.fn(),
    });
    rerender(<WorkflowRunDetail />);
    expect(screen.getByRole('alert').textContent).toContain('Failed to load workflow run');
  });
});
