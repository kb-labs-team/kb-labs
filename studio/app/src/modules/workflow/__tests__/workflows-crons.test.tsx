import * as React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import WorkflowsCrons from '../pages/WorkflowsCrons.js';

const hooks = vi.hoisted(() => ({
  useData: vi.fn(),
  useMutateData: vi.fn(),
  useProjectContext: vi.fn(),
  component: (name: string) => Object.assign(() => null, { displayName: name }),
}));

vi.mock('@kb-labs/studio-ui-kit', () => ({
  formatCompactDateTime: (date?: string) => date ?? '—',
  UITable: hooks.component('table'), UITag: hooks.component('span'), UISpace: hooks.component('div'),
  UITypographyText: hooks.component('span'), UIBadge: hooks.component('span'), UIIcon: hooks.component('i'),
  UIButton: hooks.component('button'), UICard: hooks.component('section'), UIPage: hooks.component('main'),
  UIPageHeader: hooks.component('header'),
}));
vi.mock('@kb-labs/studio-hooks', () => ({
  useData: hooks.useData,
  useMutateData: hooks.useMutateData,
  useLocale: () => ({
    locale: 'en',
    t: (key: string, _params?: Record<string, string | number>, fallback?: string) => fallback ?? key,
  }),
}));

vi.mock('@/providers/project-context-provider', () => ({
  useProjectContext: hooks.useProjectContext,
}));

type Cron = {
  id: string;
  source: 'user' | 'plugin';
  schedule: string;
  target: { workflow: string } | { handler: string };
  enabled: boolean;
  lastRun?: { id: string; status: string; time: string };
  nextFireAt?: string;
};

function cronTable(): { columns: Array<{ key: string; render: (...args: never[]) => React.ReactNode }> } {
  const root = WorkflowsCrons() as React.ReactElement<{ children: React.ReactNode }>;
  const children = React.Children.toArray(root.props.children) as React.ReactElement[];
  const table = children[1] as React.ReactElement;
  return table.props as ReturnType<typeof cronTable>;
}

function childText(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(childText).join(' ');
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) return childText(node.props.children);
  return '';
}

describe('WorkflowsCrons', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hooks.useProjectContext.mockReturnValue({ projectId: 'project-a' });
    hooks.useData.mockReturnValue({ data: { crons: [] }, isLoading: false, refetch: vi.fn() });
  });

  it('renders the schedule details and keeps plugin crons read only', () => {
    const columns = cronTable().columns;
    const find = (key: string) => columns.find(column => column.key === key)!;
    const pluginCron: Cron = {
      id: 'plugin:release:nightly', source: 'plugin', schedule: '0 2 * * *',
      target: { handler: 'release:publish' }, enabled: true,
      lastRun: { id: 'run-7', status: 'success', time: '2026-01-01T00:00:00Z' },
      nextFireAt: '2026-01-02T02:00:00Z',
    };

    expect(childText(find('schedule').render(pluginCron.schedule as never, pluginCron as never))).toContain('Every day at 02:00');
    expect(childText(find('schedule').render(pluginCron.schedule as never, pluginCron as never))).toContain('0 2 * * *');
    expect(childText(find('id').render(pluginCron.id as never, pluginCron as never))).toContain('release:publish');
    expect(childText(find('enabled').render(pluginCron.enabled as never, pluginCron as never))).toContain('Enabled');
    expect(childText(find('enabled').render(pluginCron.enabled as never, pluginCron as never))).toContain('SUCCESS');
    expect(childText(find('action').render(undefined as never, pluginCron as never))).toContain('Read only');
    expect(childText(find('schedule').render('0 9 * * 1-5' as never, pluginCron as never))).toContain('Weekdays at 09:00');
    expect(childText(find('schedule').render('0 9 * * 1' as never, pluginCron as never))).toContain('Mondays at 09:00');
  });

  it('uses the shared project context without rendering a page-local project selector', () => {
    const root = WorkflowsCrons() as React.ReactElement<{ children: React.ReactNode }>;
    const children = React.Children.toArray(root.props.children) as React.ReactElement[];
    const header = children[0] as React.ReactElement<{ actions?: React.ReactNode }>;

    expect(hooks.useProjectContext).toHaveBeenCalledOnce();
    expect(header.props.actions).toMatchObject({ props: { 'aria-label': 'Refresh schedules' } });
    expect(hooks.useData).toHaveBeenCalledWith(
      '/v1/projects/project-a/workflow/crons',
      { enabled: true },
    );
  });

  it('sends the selected user cron toggle and refreshes the list', async () => {
    const mutateAsync = vi.fn().mockResolvedValue(undefined);
    const refetch = vi.fn();
    hooks.useData.mockReturnValue({ data: { crons: [] }, isLoading: false, refetch });
    hooks.useMutateData.mockReturnValue({ isLoading: false, mutateAsync });
    const userCron: Cron = {
      id: 'nightly', source: 'user', schedule: '0 2 * * *', target: { workflow: 'release' }, enabled: true,
    };
    const action = cronTable().columns.find(column => column.key === 'action')!.render(undefined as never, userCron as never) as React.ReactElement<{ children: React.ReactNode }>;
    const toggleElement = React.Children.toArray(action.props.children).find((child): child is React.ReactElement => React.isValidElement(child) && typeof child.type === 'function' && child.type.name === 'CronToggle')!;
    const toggle = toggleElement.type as (props: { projectId: string; cron: Cron; onSuccess: () => void }) => React.ReactElement;
    const button = toggle(toggleElement.props as { projectId: string; cron: Cron; onSuccess: () => void });
    await (button.props as { onClick: () => Promise<void> }).onClick();

    expect(hooks.useMutateData).toHaveBeenCalledWith('/v1/projects/project-a/workflow/crons/nightly/disable');
    expect(mutateAsync).toHaveBeenCalledOnce();
    expect(refetch).toHaveBeenCalledOnce();
  });
});
