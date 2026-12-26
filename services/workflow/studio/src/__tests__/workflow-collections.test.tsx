import * as React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { JobStatusInfo, WorkflowInfo } from '@kb-labs/workflow-contracts';
import WorkflowsDefinitions from '../pages/WorkflowsDefinitions.js';
import WorkflowsJobs from '../pages/WorkflowsJobs.js';

const hooks = vi.hoisted(() => ({
  navigate: vi.fn(),
  useData: vi.fn(),
  useMutateData: vi.fn(),
  useProjectContext: vi.fn(),
  component: (name: string) =>
    Object.assign(({ children }: { children?: React.ReactNode }) => children ?? null, { displayName: name }),
}));

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof React>('react');
  return {
    ...actual,
    useState: (initial: unknown) => [typeof initial === 'function' ? (initial as () => unknown)() : initial, vi.fn()],
  };
});

vi.mock('react-router-dom', () => ({
  Link: hooks.component('a'),
  useNavigate: () => hooks.navigate,
}));

vi.mock('@kb-labs/sdk/studio', () => ({
  formatCompactDateTime: (date?: string | Date) => (date ? String(date) : '—'),
  formatDuration: (ms: number) => `${ms}ms`,
  UITable: hooks.component('table'),
  UISpace: hooks.component('div'),
  UITypographyText: hooks.component('span'),
  UISelect: hooks.component('select'),
  UIInput: hooks.component('input'),
  UIButton: hooks.component('button'),
  UIIcon: hooks.component('i'),
  UIPage: hooks.component('main'),
  UIPageHeader: hooks.component('header'),
  UIStatusMark: ({ label }: { label: string }) => React.createElement('span', null, label),
  useProjectScope: () => 'proj_test',
  useData: hooks.useData,
  useMutateData: hooks.useMutateData,
  usePluginI18n: () => ({
    locale: 'en',
    t: (key: string, _params?: Record<string, string | number>, fallback?: string) => fallback ?? key,
  }),
  useFormatters: () => ({
    locale: 'en',
    formatDate: (value?: string | number | Date | null, options?: Intl.DateTimeFormatOptions) =>
      value ? new Intl.DateTimeFormat('en', options).format(new Date(value)) : '—',
    formatRelativeTime: (value?: string | number | Date | null) => (value ? String(value) : '—'),
    formatNumber: (value: number) => String(value),
    compareText: (a: string, b: string) => a.localeCompare(b),
  }),
  useLocale: () => ({
    locale: 'en',
    t: (key: string, _params?: Record<string, string | number>, fallback?: string) => fallback ?? key,
  }),
}));



vi.mock('../components/RunWorkflowModal', () => ({
  RunWorkflowModal: hooks.component('RunWorkflowModal'),
}));

interface TableProps<T> {
  columns: Array<{ key: string; render: (...args: never[]) => React.ReactNode }>;
  mobileCardRender: (record: T) => React.ReactNode;
}

function getTableProps<T>(element: React.ReactElement<{ children?: React.ReactNode }>): TableProps<T> {
  const table = React.Children.toArray(element.props.children).find(
    (child): child is React.ReactElement<TableProps<T>> =>
      React.isValidElement(child) && Array.isArray((child.props as { columns?: unknown }).columns),
  );
  if (!table) throw new Error('UITable not found');
  return table.props;
}

function childText(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(childText).join(' ');
  if (React.isValidElement<{ label?: string; children?: React.ReactNode }>(node)) {
    if (typeof node.type === 'function') {
      return childText((node.type as (props: unknown) => React.ReactNode)(node.props));
    }
    return childText(node.props.children);
  }
  return '';
}

describe('WorkflowsDefinitions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hooks.useProjectContext.mockReturnValue({ projectId: 'project-a' });
    hooks.useMutateData.mockReturnValue({ isLoading: false, mutateAsync: vi.fn() });
    hooks.useData.mockReturnValue({ data: { workflows: [] }, isLoading: false });
  });

  // case: S-352.7
  it('renders workflow ID visibly alongside a distinct description without duplicating identical descriptions', () => {
    const table = getTableProps<WorkflowInfo>(WorkflowsDefinitions() as React.ReactElement<{ children?: React.ReactNode }>);
    const nameColumn = table.columns.find((column) => column.key === 'name')!;

    const withDistinctDesc: WorkflowInfo = {
      id: 'journey-hello',
      name: 'Journey Hello',
      description: 'Sends a friendly greeting.',
      source: 'standalone',
      status: 'active',
      version: '1.2.0',
    };
    const desktopText = childText(nameColumn.render(withDistinctDesc.name as never, withDistinctDesc as never));
    expect(desktopText).toContain('Journey Hello');
    expect(desktopText).toContain('Sends a friendly greeting.');
    expect(desktopText).toContain('journey-hello');

    const mobileText = childText(table.mobileCardRender(withDistinctDesc));
    expect(mobileText).toContain('Sends a friendly greeting.');
    expect(mobileText).toContain('journey-hello');

    const withDuplicateDesc: WorkflowInfo = {
      ...withDistinctDesc,
      description: 'Journey Hello',
    };
    const duplicateDesktopText = childText(nameColumn.render(withDuplicateDesc.name as never, withDuplicateDesc as never));
    expect(duplicateDesktopText.match(/Journey Hello/g)).toHaveLength(1);
    expect(duplicateDesktopText).toContain('journey-hello');
  });
});

describe('WorkflowsJobs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hooks.useProjectContext.mockReturnValue({ projectId: 'project-a' });
    hooks.useData.mockReturnValue({ data: { jobs: [] }, isLoading: false });
  });

  // case: S-352.8
  it('renders full job ID visibly and Title Case status label on desktop and mobile', () => {
    const table = getTableProps<JobStatusInfo>(WorkflowsJobs() as React.ReactElement<{ children?: React.ReactNode }>);
    const jobColumn = table.columns.find((column) => column.key === 'type')!;
    const statusColumn = table.columns.find((column) => column.key === 'status')!;

    const job: JobStatusInfo = {
      id: 'job-1234567890abcdef',
      type: 'release:publish',
      status: 'failed',
      createdAt: '2026-01-01T00:00:00Z',
      startedAt: '2026-01-01T00:01:00Z',
      finishedAt: '2026-01-01T00:02:30Z',
      attempt: 2,
      maxRetries: 4,
      error: 'Registry upload failed after retries.',
    };

    const jobText = childText(jobColumn.render(job.type as never, job as never));
    expect(jobText).toContain('release:publish');
    expect(jobText).toContain('job-1234567890abcdef');

    const statusText = childText(statusColumn.render(job.status as never, job as never));
    expect(statusText).toContain('Failed');

    const mobileText = childText(table.mobileCardRender(job));
    expect(mobileText).toContain('job-1234567890abcdef');
    expect(mobileText).toContain('Failed');
  });
});
