import * as React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { JobRun, JobStatusInfo, StepRun, WorkflowInfo, WorkflowRun } from '@kb-labs/workflow-contracts';
import WorkflowsDefinitions from '../pages/WorkflowsDefinitions.js';
import WorkflowDefinitionDetail from '../pages/WorkflowDefinitionDetail.js';
import WorkflowsJobs from '../pages/WorkflowsJobs.js';
import WorkflowsRuns from '../pages/WorkflowsRuns.js';
import { BoardView } from '../components/board/BoardView.js';
import { TableView } from '../components/table/TableView.js';

const hooks = vi.hoisted(() => ({
  navigate: vi.fn(),
  useData: vi.fn(),
  useMutateData: vi.fn(),
  useProjectContext: vi.fn(),
  useUIMessage: vi.fn(() => [{ error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() }, null]),
  stateValues: [] as unknown[],
  stateIndex: 0,
  component: (name: string) =>
    Object.assign(({ children }: { children?: React.ReactNode }) => children ?? null, { displayName: name }),
}));

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof React>('react');
  return {
    ...actual,
    useState: (initial: unknown) => {
      const idx = hooks.stateIndex++;
      if (idx < hooks.stateValues.length) {
        return [hooks.stateValues[idx], vi.fn()];
      }
      return [typeof initial === 'function' ? (initial as () => unknown)() : initial, vi.fn()];
    },
    useMemo: (factory: () => unknown) => factory(),
    useRef: (initial: unknown) => ({ current: initial }),
    useEffect: () => {},
  };
});

vi.mock('react-router-dom', () => ({
  Link: hooks.component('a'),
  useNavigate: () => hooks.navigate,
  useParams: () => ({ workflowId: 'plugin-wf' }),
}));

vi.mock('@kb-labs/sdk/studio', () => ({
  StudioApiError: class StudioApiError extends Error {
    readonly status: number;
    constructor(options: { status: number; message: string }) {
      super(options.message);
      this.name = 'StudioApiError';
      this.status = options.status;
    }
  },
  formatCompactDateTime: (date?: string | Date) => (date ? String(date) : '—'),
  formatDuration: (ms: number) => `${ms}ms`,
  UIAccordion: ({ items }: { items: Array<{ key: string; label: string; children: React.ReactNode }> }) =>
    React.createElement(
      'div',
      { 'data-accordion': 'true' },
      items.map((item) => React.createElement('div', { key: item.key }, item.label, item.children)),
    ),
  UICard: ({ title, children, ...rest }: { title?: React.ReactNode; children?: React.ReactNode } & Record<string, unknown>) =>
    React.createElement('div', { 'data-card': 'true', ...rest }, title, children),
  UICodeBlock: ({ code }: { code: string }) =>
    React.createElement('pre', { 'data-code-block': 'true' }, code),
  UICopyButton: ({ value }: { value: string | (() => string) }) =>
    React.createElement('button', { type: 'button', 'data-copy': typeof value === 'function' ? '' : value }, 'Copy'),
  UIDrawer: ({ open, title, children }: { open?: boolean; title?: React.ReactNode; children?: React.ReactNode }) =>
    open ? React.createElement('div', { 'data-drawer': 'true' }, title, children) : null,
  UIKeyValueList: ({ items }: { items: Array<{ key: string; label: string; value: React.ReactNode }> }) =>
    React.createElement(
      'dl',
      { 'data-kv-list': 'true' },
      items.map((item) =>
        React.createElement(React.Fragment, { key: item.key }, React.createElement('dt', null, item.label), React.createElement('dd', null, item.value)),
      ),
    ),
  UIAlert: ({ message, description, action }: { message: React.ReactNode; description?: React.ReactNode; action?: React.ReactNode }) =>
    React.createElement('div', { role: 'alert' }, message, description, action),
  UIEmptyState: ({ description, action }: { description?: React.ReactNode; action?: React.ReactNode }) =>
    React.createElement('div', { 'data-empty': 'true' }, description, action),
  UISkeleton: () => React.createElement('div', { 'data-skeleton': 'true' }),
  UITable: hooks.component('table'),
  UISpace: hooks.component('div'),
  UITypographyText: hooks.component('span'),
  UISelect: hooks.component('select'),
  UISegmented: ({ options, value }: { options: Array<{ label: string; value: string }>; value: string }) =>
    React.createElement('div', { 'data-segmented': value }, options.map((opt) => opt.label).join(' | ')),
  UIInput: hooks.component('input'),
  UIButton: ({ children, onClick }: { children?: React.ReactNode; onClick?: () => void }) =>
    React.createElement('button', { onClick }, children),
  UIIcon: hooks.component('i'),
  UIPage: hooks.component('main'),
  UIPageHeader: hooks.component('header'),
  UIStatusMark: ({ label }: { label: string }) => React.createElement('span', null, label),
  UITag: ({ children }: { children?: React.ReactNode }) => React.createElement('span', null, children),
  useProjectScope: () => 'proj_test',
  useShellBack: vi.fn(),
  useUIMessage: hooks.useUIMessage,
  useAsyncAction: (fn: () => Promise<void>) => ({ isPending: false, run: fn }),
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

vi.mock('../components/triage/RunCard', () => ({
  RunCard: ({ run }: { run: WorkflowRun }) => React.createElement('div', { 'data-run-card': run.id }, run.name),
}));

vi.mock('../components/shared/WorkflowStatusBadge', () => ({
  WorkflowStatusBadge: ({ status }: { status: string }) => React.createElement('span', null, status),
}));

vi.mock('../components/shared/ViewModeSelector', () => ({
  ViewModeSelector: () => null,
}));

interface TableProps<T> {
  columns: Array<{ key: string; render: (...args: never[]) => React.ReactNode }>;
  mobileCardRender: (record: T) => React.ReactNode;
  onRow?: (record: T) => { style?: React.CSSProperties; onClick?: () => void };
}

function getTableProps<T>(element: React.ReactElement<{ children?: React.ReactNode }>): TableProps<T> {
  const table = React.Children.toArray(element.props.children).find(
    (child): child is React.ReactElement<TableProps<T>> =>
      React.isValidElement(child) && Array.isArray((child.props as { columns?: unknown }).columns),
  );
  if (!table) {throw new Error('UITable not found');}
  return table.props;
}

function childText(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') {return String(node);}
  if (Array.isArray(node)) {return node.map(childText).join(' ');}
  if (React.isValidElement<{ label?: string; children?: React.ReactNode }>(node)) {
    if (typeof node.type === 'function') {
      return childText((node.type as (props: unknown) => React.ReactNode)(node.props));
    }
    return childText(node.props.children);
  }
  return '';
}

function findElements(
  node: React.ReactNode,
  predicate: (el: React.ReactElement<Record<string, unknown>>) => boolean,
): React.ReactElement<Record<string, unknown>>[] {
  const out: React.ReactElement<Record<string, unknown>>[] = [];
  if (Array.isArray(node)) {
    for (const item of node) {
      out.push(...findElements(item, predicate));
    }
    return out;
  }
  if (React.isValidElement<Record<string, unknown>>(node)) {
    if (predicate(node)) {
      out.push(node);
    }
    if (node.props.action) {
      out.push(...findElements(node.props.action as React.ReactNode, predicate));
    }
    out.push(...findElements(node.props.children as React.ReactNode, predicate));
  }
  return out;
}

describe('WorkflowsDefinitions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hooks.stateValues = [];
    hooks.stateIndex = 0;
    hooks.useProjectContext.mockReturnValue({ projectId: 'project-a' });
    hooks.useMutateData.mockReturnValue({ isLoading: false, mutateAsync: vi.fn() });
    hooks.useData.mockReturnValue({ data: { workflows: [] }, isLoading: false, error: null, refetch: vi.fn() });
  });

  // case: S-352.7
  it('renders humanized workflow title alongside a distinct description without duplicating identical descriptions', () => {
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

    const mobileText = childText(table.mobileCardRender(withDistinctDesc));
    expect(mobileText).toContain('Journey Hello');
    expect(mobileText).toContain('Sends a friendly greeting.');

    const withDuplicateDesc: WorkflowInfo = {
      ...withDistinctDesc,
      description: 'Journey Hello',
    };
    const duplicateDesktopText = childText(nameColumn.render(withDuplicateDesc.name as never, withDuplicateDesc as never));
    expect(duplicateDesktopText.match(/Journey Hello/g)).toHaveLength(1);
  });

  it('renders error alert with Retry instead of empty table when loading fails', () => {
    const refetch = vi.fn();
    hooks.useData.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error('Backend unavailable'),
      refetch,
    });
    const el = WorkflowsDefinitions() as React.ReactElement<{ children?: React.ReactNode }>;
    const text = childText(el);
    expect(text).toContain('Failed to load workflow definitions');
    expect(text).toContain('Backend unavailable');
    expect(text).toContain('Retry');

    const retryBtn = findElements(el, (node) => typeof node.props.onClick === 'function' && childText(node) === 'Retry')[0];
    expect(retryBtn).toBeTruthy();
    (retryBtn!.props.onClick as () => void)();
    expect(refetch).toHaveBeenCalledTimes(1);
    const tables = findElements(el, (node) => Array.isArray(node.props.columns));
    expect(tables).toHaveLength(0);
  });
});

describe('WorkflowDefinitionDetail', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hooks.stateValues = [];
    hooks.stateIndex = 0;
    hooks.useProjectContext.mockReturnValue({ projectId: 'project-a' });
    hooks.useMutateData.mockReturnValue({ isLoading: false, mutateAsync: vi.fn() });
  });

  it('shows a load-error alert with Retry instead of "No steps recorded yet." when runs fail for a manifest workflow', () => {
    const refetchRuns = vi.fn();
    hooks.useData.mockImplementation((endpoint: string) => {
      if (endpoint.endsWith('/workflows/plugin-wf/runs')) {
        return {
          data: undefined,
          isLoading: false,
          error: new Error('Runs endpoint failed'),
          refetch: refetchRuns,
        };
      }
      if (endpoint.endsWith('/workflows/plugin-wf')) {
        return {
          data: {
            id: 'plugin-wf',
            name: 'Plugin Workflow',
            source: 'manifest',
            status: 'active',
            version: '1.0.0',
          } satisfies WorkflowInfo,
          isLoading: false,
          error: null,
          refetch: vi.fn(),
        };
      }
      return {
        data: undefined,
        isLoading: false,
        error: null,
        refetch: vi.fn(),
      };
    });

    const el = WorkflowDefinitionDetail() as React.ReactElement<{ children?: React.ReactNode }>;
    const previewSection = findElements(
      el,
      (node) => node.type === 'section' && node.props['aria-labelledby'] === 'workflow-preview-heading',
    )[0];
    expect(previewSection).toBeTruthy();
    const previewText = childText(previewSection);
    expect(previewText).not.toContain('No steps recorded yet.');
    expect(previewText).toContain('Failed to load workflow runs');
    expect(previewText).toContain('Runs endpoint failed');

    const retryBtn = findElements(
      previewSection,
      (node) => typeof node.props.onClick === 'function' && childText(node) === 'Retry',
    )[0];
    expect(retryBtn).toBeTruthy();
    (retryBtn!.props.onClick as () => void)();
    expect(refetchRuns).toHaveBeenCalledTimes(1);
  });
});

describe('WorkflowsJobs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hooks.stateValues = [];
    hooks.stateIndex = 0;
    hooks.useProjectContext.mockReturnValue({ projectId: 'project-a' });
    hooks.useData.mockReturnValue({ data: { jobs: [] }, isLoading: false, error: null, refetch: vi.fn() });
  });

  // case: S-352.8
  it('renders canonical short job ID and Title Case status label on desktop and mobile', () => {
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

    const jobNode = jobColumn.render(job.type as never, job as never);
    const jobText = childText(jobNode);
    expect(jobText).toContain('release:publish');
    expect(jobText).toContain('#job-1234');
    expect(jobText).toContain('Registry upload failed after retries.');
    const desktopTitleBtn = findElements(
      jobNode,
      (node) => node.type === 'button' && childText(node) === 'release:publish',
    )[0];
    expect(desktopTitleBtn).toBeTruthy();
    expect(desktopTitleBtn!.props.onClick).toBeTypeOf('function');

    const statusNode = statusColumn.render(job.status as never, job as never);
    const statusText = childText(statusNode);
    expect(statusText).toContain('Failed');
    expect(findElements(statusNode, (node) => node.props['data-accordion'] === 'true')).toHaveLength(0);
    expect(findElements(statusNode, (node) => node.props['data-code-block'] === 'true')).toHaveLength(0);

    const mobileNode = table.mobileCardRender(job);
    const mobileText = childText(mobileNode);
    expect(mobileText).toContain('#job-1234');
    expect(mobileText).toContain('Failed');
    expect(mobileText).toContain('Registry upload failed after retries.');
    expect(findElements(mobileNode, (node) => node.props['data-accordion'] === 'true')).toHaveLength(0);
    expect(findElements(mobileNode, (node) => node.props['data-code-block'] === 'true')).toHaveLength(0);
    expect(table.onRow?.(job).onClick).toBeTypeOf('function');
  });

  it('renders error alert with Retry instead of empty table when jobs request fails', () => {
    const refetch = vi.fn();
    hooks.useData.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error('Permission denied'),
      refetch,
    });
    const el = WorkflowsJobs() as React.ReactElement<{ children?: React.ReactNode }>;
    const text = childText(el);
    expect(text).toContain('Failed to load background jobs');
    expect(text).toContain('Permission denied');
    const retryBtn = findElements(el, (node) => typeof node.props.onClick === 'function' && childText(node) === 'Retry')[0];
    (retryBtn!.props.onClick as () => void)();
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(findElements(el, (node) => Array.isArray(node.props.columns))).toHaveLength(0);
  });
});

describe('WorkflowsRuns', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hooks.stateValues = [];
    hooks.stateIndex = 0;
    hooks.useMutateData.mockReturnValue({ isLoading: false, mutateAsync: vi.fn() });
  });

  it('renders error alert with Retry instead of empty state when runs request fails', () => {
    const refetch = vi.fn();
    hooks.useData.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error('Network error'),
      refetch,
    });
    const el = WorkflowsRuns() as React.ReactElement<{ children?: React.ReactNode }>;
    const text = childText(el);
    expect(text).toContain('Failed to load workflow runs');
    expect(text).toContain('Network error');
    expect(text).not.toContain('No runs found');
    const retryBtn = findElements(el, (node) => typeof node.props.onClick === 'function' && childText(node) === 'Retry')[0];
    (retryBtn!.props.onClick as () => void)();
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('keeps the scope selector visible when a non-default scope is selected even with no runs', () => {
    hooks.stateValues = ['triage', 'user', { limit: 50 }, false];
    hooks.useData.mockReturnValue({
      data: { runs: [], total: 0 },
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    });
    const el = WorkflowsRuns() as React.ReactElement<{ children?: React.ReactNode }>;
    const segmented = findElements(el, (node) => {
      const options = node.props.options;
      return Array.isArray(options) && options.some((opt) => (opt as { value?: string }).value === 'user');
    });
    expect(segmented).toHaveLength(1);
    expect(segmented[0]!.props.value).toBe('user');
  });
});

describe('BoardView and TableView', () => {
  const ts = '2026-01-01T00:00:00.000Z';
  const makeRun = (id: string, status: WorkflowRun['status'], jobs: JobRun[] = []): WorkflowRun => ({
    id,
    name: `wf-${id}`,
    tenantId: 'default',
    version: '1.0.0',
    status,
    eventSequence: 0,
    createdAt: ts,
    queuedAt: ts,
    trigger: { type: 'manual' },
    jobs,
  });

  it('groups runs by derived effective status including waiting_approval, waiting_event, and skipped', () => {
    const approvalStep: StepRun = {
      id: 's-app', runId: 'r-app', jobId: 'j-app', name: 'Approve', index: 0,
      status: 'waiting_approval', eventSequence: 0, queuedAt: ts, attempt: 0,
      spec: { name: 'Approve', uses: 'builtin:approval' },
    };
    const waitEventStep: StepRun = {
      id: 's-evt', runId: 'r-evt', jobId: 'j-evt', name: 'Wait', index: 0,
      status: 'waiting_child', eventSequence: 0, queuedAt: ts, attempt: 0,
      spec: { name: 'Wait', uses: 'builtin:wait-event' },
      metadata: { waitReason: 'wait-event' },
    };
    const runs: WorkflowRun[] = [
      makeRun('r-app', 'running', [{
        id: 'j-app', runId: 'r-app', tenantId: 'default', jobName: 'main',
        status: 'running', eventSequence: 0, runsOn: 'local', queuedAt: ts, attempt: 0,
        hooks: {}, steps: [approvalStep],
      }]),
      makeRun('r-evt', 'running', [{
        id: 'j-evt', runId: 'r-evt', tenantId: 'default', jobName: 'main',
        status: 'running', eventSequence: 0, runsOn: 'local', queuedAt: ts, attempt: 0,
        hooks: {}, steps: [waitEventStep],
      }]),
      makeRun('r-skip', 'skipped'),
    ];
    const el = BoardView({ runs, onRunClick: vi.fn() }) as React.ReactElement<{ children?: React.ReactNode }>;
    const text = childText(el);
    expect(text).toContain('Waiting Approval');
    expect(text).toContain('Waiting for event');
    expect(text).toContain('Skipped');
    expect(text).not.toContain('Running');
  });

  it('does not attach a duplicate onClick handler inside TableView mobileCardRender', () => {
    const onRunClick = vi.fn();
    const table = TableView({ runs: [makeRun('r-1', 'success')], loading: false, onRunClick }) as React.ReactElement<{
      mobileCardRender: (run: WorkflowRun) => React.ReactElement<{ onClick?: () => void; onKeyDown?: (e: unknown) => void }>;
      onRow: (run: WorkflowRun) => { onClick: () => void };
      columns: Array<{ key: string; responsive?: string[] }>;
    }>;
    const card = table.props.mobileCardRender(makeRun('r-1', 'success'));
    expect(card.props.onClick).toBeUndefined();
    expect(typeof card.props.onKeyDown).toBe('function');
    expect(table.props.onRow(makeRun('r-1', 'success')).onClick).toBeTypeOf('function');
    const actorColumn = table.props.columns.find((col) => col.key === 'actor');
    expect(actorColumn?.responsive).toEqual(['lg']);
  });
});
