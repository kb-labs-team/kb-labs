import * as React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import WorkflowsCrons, { describeSchedule } from '../pages/WorkflowsCrons.js';

const hooks = vi.hoisted(() => ({
  useData: vi.fn(),
  useMutateData: vi.fn(),
  useProjectContext: vi.fn(),
  component: (name: string) => Object.assign(() => null, { displayName: name }),
}));

vi.mock('react-router-dom', () => ({
  Link: ({ to, children, ...rest }: { to: string; children?: React.ReactNode }) =>
    React.createElement('a', { href: to, ...rest }, children),
}));

vi.mock('@kb-labs/sdk/studio', () => ({
  formatCompactDateTime: (date?: string) => date ?? '—',
  UITable: hooks.component('table'), UITag: hooks.component('span'), UISpace: hooks.component('div'),
  UITypographyText: hooks.component('span'), UIBadge: hooks.component('span'), UIIcon: hooks.component('i'),
  UIButton: hooks.component('button'), UICard: hooks.component('section'), UIPage: hooks.component('main'),
  UIPageHeader: hooks.component('header'),
  useProjectScope: () => hooks.useProjectContext()?.projectId,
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

function findLink(node: React.ReactNode): React.ReactElement<{ href?: string; to?: string; children?: React.ReactNode }> | null {
  if (!node) return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findLink(child);
      if (found) return found;
    }
    return null;
  }
  if (React.isValidElement<{ href?: string; to?: string; children?: React.ReactNode }>(node)) {
    if (typeof node.props.to === 'string' || typeof node.props.href === 'string') return node;
    return findLink(node.props.children);
  }
  return null;
}

describe('WorkflowsCrons', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hooks.useProjectContext.mockReturnValue({ projectId: 'project-a' });
    hooks.useData.mockReturnValue({ data: { crons: [] }, isLoading: false, refetch: vi.fn() });
  });

  it('formats step cron expressions without literal */N artifacts', () => {
    const tEn = (_key: string, _params?: Record<string, string | number>, fallback?: string) => fallback ?? _key;
    expect(describeSchedule('*/5 * * * *', tEn)).toBe('Every 5 minutes');
    expect(describeSchedule('*/30 * * * *', tEn)).toBe('Every 30 minutes');
    expect(describeSchedule('*/1 * * * *', tEn)).toBe('Every minute');
    expect(describeSchedule('0 */2 * * *', tEn)).toBe('Every 2 hours');
    expect(describeSchedule('15 */2 * * *', tEn)).toBe('Every 2 hours at :15');
    expect(describeSchedule('0 * * * *', tEn)).toBe('Every hour');
    expect(describeSchedule('30 * * * *', tEn)).toBe('Every hour at minute 30');
    expect(describeSchedule('*/5 * * * *', tEn)).not.toContain('*/');
  });

  it('renders separate Owner and Actions columns and makes Last run a clickable link', () => {
    const columns = cronTable().columns;
    const find = (key: string) => columns.find(column => column.key === key)!;
    const pluginCron: Cron = {
      id: 'plugin:release:nightly', source: 'plugin', schedule: '0 2 * * *',
      target: { handler: 'release:publish' }, enabled: true,
      lastRun: { id: 'run-7', status: 'failed', time: '2026-01-01T00:00:00Z' },
      nextFireAt: '2026-01-02T02:00:00Z',
    };

    expect(find('owner')).toBeDefined();
    expect(find('action')).toBeDefined();
    expect(childText(find('schedule').render(pluginCron.schedule as never, pluginCron as never))).toContain('Every day at 02:00');
    expect(childText(find('schedule').render('*/5 * * * *' as never, pluginCron as never))).toContain('Every 5 minutes');
    expect(childText(find('id').render(pluginCron.id as never, pluginCron as never))).toContain('release:publish');
    expect(childText(find('enabled').render(pluginCron.enabled as never, pluginCron as never))).toContain('Enabled');
    expect(childText(find('enabled').render(pluginCron.enabled as never, pluginCron as never))).toContain('FAILED');
    const lastLink = findLink(find('enabled').render(pluginCron.enabled as never, pluginCron as never));
    expect(lastLink?.props.to).toBe('/p/workflows/runs/run-7');
    expect(childText(find('owner').render(undefined as never, pluginCron as never))).toContain('Plugin');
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

  it('sends the selected user cron toggle from the Actions column and refreshes the list', async () => {
    const mutateAsync = vi.fn().mockResolvedValue(undefined);
    const refetch = vi.fn();
    hooks.useData.mockReturnValue({ data: { crons: [] }, isLoading: false, refetch });
    hooks.useMutateData.mockReturnValue({ isLoading: false, mutateAsync });
    const userCron: Cron = {
      id: 'nightly', source: 'user', schedule: '0 2 * * *', target: { workflow: 'release' }, enabled: true,
    };
    const toggleElement = cronTable().columns.find(column => column.key === 'action')!.render(undefined as never, userCron as never) as React.ReactElement;
    const toggle = toggleElement.type as (props: { projectId: string; cron: Cron; onSuccess: () => void }) => React.ReactElement;
    const button = toggle(toggleElement.props as { projectId: string; cron: Cron; onSuccess: () => void });
    await (button.props as { onClick: () => Promise<void> }).onClick();

    expect(hooks.useMutateData).toHaveBeenCalledWith('/v1/projects/project-a/workflow/crons/nightly/disable');
    expect(mutateAsync).toHaveBeenCalledOnce();
    expect(refetch).toHaveBeenCalledOnce();
  });
});
