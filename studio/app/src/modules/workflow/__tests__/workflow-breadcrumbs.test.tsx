import * as React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import WorkflowsRuns from '../pages/WorkflowsRuns.js';
import WorkflowsDefinitions from '../pages/WorkflowsDefinitions.js';
import WorkflowsJobs from '../pages/WorkflowsJobs.js';
import WorkflowsCrons from '../pages/WorkflowsCrons.js';
import WorkflowDefinitionDetail from '../pages/WorkflowDefinitionDetail.js';

const hooks = vi.hoisted(() => ({
  navigate: vi.fn(),
  useData: vi.fn(),
  useMutateData: vi.fn(),
  useProjectContext: vi.fn(),
  useParams: vi.fn(),
  component: (name: string) => Object.assign(() => null, { displayName: name }),
}));

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof React>('react');
  return {
    ...actual,
    useState: (initial: unknown) => [typeof initial === 'function' ? (initial as () => unknown)() : initial, vi.fn()],
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useEffect: () => undefined,
    useMemo: <T,>(fn: () => T) => fn(),
  };
});

vi.mock('react-router-dom', () => ({
  Link: hooks.component('a'),
  useNavigate: () => hooks.navigate,
  useParams: hooks.useParams,
}));

vi.mock('@kb-labs/studio-ui-kit', () => ({
  UIPage: hooks.component('main'),
  UIPageHeader: hooks.component('header'),
  UIButton: hooks.component('button'),
  UISelect: hooks.component('select'),
  UIIcon: hooks.component('i'),
  UIInput: hooks.component('input'),
  UITable: hooks.component('table'),
  UITag: hooks.component('span'),
  UISpace: hooks.component('div'),
  UITypographyText: hooks.component('span'),
  UIBadge: hooks.component('span'),
  UICard: hooks.component('section'),
  UIEmptyState: hooks.component('div'),
  UISkeleton: hooks.component('div'),
  UIAlert: hooks.component('div'),
  UITooltip: hooks.component('div'),
  useUIMessage: () => [{ success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }, null],
}));

vi.mock('@kb-labs/studio-hooks', () => ({
  useData: hooks.useData,
  useMutateData: hooks.useMutateData,
  useShellBack: vi.fn(),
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

vi.mock('@/providers/project-context-provider', () => ({
  useProjectContext: hooks.useProjectContext,
}));

vi.mock('../components/shared/ViewModeSelector', () => ({
  ViewModeSelector: hooks.component('ViewModeSelector'),
}));
vi.mock('../components/triage/TriageView', () => ({
  TriageView: hooks.component('TriageView'),
}));
vi.mock('../components/board/BoardView', () => ({
  BoardView: hooks.component('BoardView'),
}));
vi.mock('../components/table/TableView', () => ({
  TableView: hooks.component('TableView'),
}));
vi.mock('../components/RunWorkflowModal', () => ({
  RunWorkflowModal: hooks.component('RunWorkflowModal'),
}));

type BreadcrumbItem = { title: string; href?: string };

function getHeaderBreadcrumbs(element: React.ReactElement): BreadcrumbItem[] | undefined {
  const children = React.Children.toArray((element.props as { children?: React.ReactNode }).children);
  const header = children.find(
    (child): child is React.ReactElement<{ breadcrumbs?: BreadcrumbItem[] }> =>
      React.isValidElement(child) && 'title' in (child.props as Record<string, unknown>),
  );
  return header?.props.breadcrumbs;
}

function getWorkflowsBreadcrumbHref(element: React.ReactElement): string | undefined {
  return getHeaderBreadcrumbs(element)?.find((item) => item.title === 'Workflows')?.href;
}

describe('workflow page breadcrumbs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hooks.useProjectContext.mockReturnValue({ projectId: 'project-a' });
    hooks.useParams.mockReturnValue({ workflowId: 'wf-1' });
    hooks.useMutateData.mockReturnValue({ isLoading: false, mutateAsync: vi.fn() });
    hooks.useData.mockImplementation((endpoint: string) => {
      if (endpoint.includes('/workflows/wf-1')) {
        return {
          data: { id: 'wf-1', name: 'Demo Workflow', version: '1.0.0', jobs: {} },
          isLoading: false,
          error: null,
          refetch: vi.fn(),
        };
      }
      return {
        data: { runs: [], total: 0, workflows: [], jobs: [], crons: [] },
        isLoading: false,
        error: null,
        refetch: vi.fn(),
      };
    });
  });

  // case: S-122.8
  it('omits duplicate body breadcrumbs on top-level Workflows collection pages', () => {
    expect(getHeaderBreadcrumbs(WorkflowsRuns() as React.ReactElement)).toBeUndefined();
    expect(getHeaderBreadcrumbs(WorkflowsDefinitions() as React.ReactElement)).toBeUndefined();
    expect(getHeaderBreadcrumbs(WorkflowsJobs() as React.ReactElement)).toBeUndefined();
    expect(getHeaderBreadcrumbs(WorkflowsCrons() as React.ReactElement)).toBeUndefined();
  });

  // case: S-122.8
  it('links the Workflows breadcrumb to /p/workflows/runs on Workflow Definition Detail', () => {
    expect(getWorkflowsBreadcrumbHref(WorkflowDefinitionDetail() as React.ReactElement)).toBe('/p/workflows/runs');
  });

  it('deduplicates redundant standalone tag and renders execution preview on Workflow Definition Detail', () => {
    const collectText = (node: React.ReactNode): string => {
      if (typeof node === 'string' || typeof node === 'number') return String(node);
      if (Array.isArray(node)) return node.map(collectText).join(' ');
      if (React.isValidElement<{ children?: React.ReactNode; label?: string }>(node)) {
        return [node.props.label, collectText(node.props.children)].filter(Boolean).join(' ');
      }
      return '';
    };

    hooks.useData.mockImplementation((endpoint: string) => {
      if (endpoint.endsWith('/workflows/wf-1')) {
        return {
          data: {
            id: 'wf-1',
            name: 'Demo Workflow',
            source: 'standalone',
            version: '1.0.0',
            tags: ['standalone', 'ci'],
          },
          isLoading: false,
          error: null,
          refetch: vi.fn(),
        };
      }
      if (endpoint.endsWith('/workflows/wf-1/runs')) {
        return {
          data: { runs: [{ id: 'run-42', workflowId: 'wf-1', status: 'success', trigger: { type: 'manual' }, startedAt: '2026-01-01T00:00:00Z' }] },
          isLoading: false,
          error: null,
          refetch: vi.fn(),
        };
      }
      if (endpoint.endsWith('/runs/run-42')) {
        return {
          data: {
            run: {
              id: 'run-42',
              jobs: [
                {
                  id: 'job-1',
                  jobName: 'Verify',
                  steps: [{ id: 'step-1', name: 'Run tests', spec: { summary: 'Run unit tests' } }],
                },
              ],
            },
          },
          isLoading: false,
          error: null,
          refetch: vi.fn(),
        };
      }
      return { data: { runs: [], total: 0, workflows: [], jobs: [], crons: [] }, isLoading: false, error: null, refetch: vi.fn() };
    });

    const element = WorkflowDefinitionDetail() as React.ReactElement;
    const text = collectText(element);
    expect(text.match(/\bstandalone\b/gi)).toHaveLength(1);
    expect(text).toContain('ci');
    expect(text).toContain('Execution Preview');
    expect(text).toContain('Verify');
    expect(text).toContain('Run unit tests');
  });
});
