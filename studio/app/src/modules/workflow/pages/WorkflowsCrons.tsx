/**
 * @module @kb-labs/studio-app/modules/workflows/pages/workflows-crons-page
 * Project schedules.
 */

import * as React from 'react';
import { useMutateData, useData } from '@kb-labs/studio-hooks';
import { UITable, UITag, UISpace, UITypographyText, UIButton, UIIcon, UIPage, UIPageHeader } from '@kb-labs/studio-ui-kit';
import { projectWorkflowEndpoint } from '@kb-labs/workflow-contracts/routes';
import { useProjectContext } from '@/providers/project-context-provider';

interface CronInfo {
  id: string;
  source: 'user' | 'plugin';
  schedule: string;
  timezone?: string;
  target: { workflow: string } | { handler: string };
  enabled: boolean;
  lastRun?: { id: string; status: string; time: string };
  nextFireAt?: string;
}

function describeSchedule(expression: string): string {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return expression;
  const [minute, hour, day, month, weekday] = fields;
  if (!minute || !hour || !day || !month || !weekday) return expression;
  if (day === '*' && month === '*') {
    if (hour === '*' && minute === '*') return 'Every minute';
    if (hour === '*') return `Every hour at minute ${minute}`;
    if (/^\d+$/.test(hour) && /^\d+$/.test(minute)) {
      const time = `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`;
      if (weekday === '*') return `Every day at ${time}`;
      if (weekday === '1-5') return `Weekdays at ${time}`;
      const days: Record<string, string> = { '0': 'Sundays', '7': 'Sundays', '1': 'Mondays', '2': 'Tuesdays', '3': 'Wednesdays', '4': 'Thursdays', '5': 'Fridays', '6': 'Saturdays' };
      if (days[weekday]) return `${days[weekday]} at ${time}`;
    }
  }
  return expression;
}

function formatDate(date?: string, timezone = 'UTC') {
  if (!date) return 'No run yet';
  const parsed = new Date(date);
  if (Number.isNaN(parsed.getTime())) return date;
  try {
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: 'medium', timeStyle: 'short', timeZone: timezone, timeZoneName: 'short',
    }).format(parsed);
  } catch {
    return parsed.toLocaleString();
  }
}

function runStatusColor(status: string) {
  if (status === 'success') return 'success';
  if (status === 'failed') return 'error';
  if (status === 'running') return 'processing';
  return 'default';
}

export default function WorkflowsCrons() {
  const { projectId: selectedProjectId } = useProjectContext();
  const projectId = selectedProjectId ?? '';
  const hasProjects = Boolean(selectedProjectId);
  const { data: cronsData, isLoading, refetch } = useData<{ crons: CronInfo[] }>(projectWorkflowEndpoint(projectId, 'crons'), { enabled: hasProjects });
  const crons = cronsData?.crons ?? [];
  const columns = [
    {
      title: 'Schedule & target', dataIndex: 'id', key: 'id', width: '32%',
      render: (id: string, cron: CronInfo) => (
        <div>
          <UITypographyText className="typo-body" strong style={{ display: 'block' }}>{id}</UITypographyText>
          <UITypographyText className="typo-caption text-secondary" style={{ display: 'block' }}>
            {'workflow' in cron.target ? `Workflow · ${cron.target.workflow}` : `Job · ${cron.target.handler}`}
          </UITypographyText>
        </div>
      ),
    },
    {
      title: 'Cadence', dataIndex: 'schedule', key: 'schedule', width: '23%',
      render: (schedule: string, cron: CronInfo) => (
        <div>
          <UITypographyText className="typo-body" style={{ display: 'block' }}>{describeSchedule(schedule)}</UITypographyText>
          <UITypographyText className="typo-caption text-tertiary" code style={{ display: 'block' }}>{schedule}</UITypographyText>
          <UITypographyText className="typo-caption text-secondary" style={{ display: 'block' }}>{cron.timezone || 'UTC'}</UITypographyText>
        </div>
      ),
    },
    {
      title: 'Execution', dataIndex: 'enabled', key: 'enabled', width: '28%',
      render: (enabled: boolean, cron: CronInfo) => (
        <div>
          <UITypographyText className="typo-caption" strong style={{ display: 'block' }}>{enabled ? 'Enabled' : 'Disabled'}</UITypographyText>
          <UITypographyText className="typo-caption text-secondary" style={{ display: 'block' }}>
            Last: {cron.lastRun ? `${cron.lastRun.status.toUpperCase()} · ${formatDate(cron.lastRun.time, cron.timezone || 'UTC')}` : 'No run yet'}
          </UITypographyText>
          {cron.lastRun && <UITypographyText className="typo-caption text-tertiary" code style={{ display: 'block' }} title={cron.lastRun.id}>{cron.lastRun.id}</UITypographyText>}
          <UITypographyText className="typo-caption text-secondary" style={{ display: 'block' }}>
            Next: {cron.nextFireAt ? formatDate(cron.nextFireAt, cron.timezone || 'UTC') : enabled ? 'Not available' : 'Not scheduled'}
          </UITypographyText>
        </div>
      ),
    },
    {
      title: 'Source & action', key: 'action', width: '17%',
      render: (_: unknown, cron: CronInfo) => (
        <div>
          <UITypographyText className="typo-caption text-secondary" style={{ display: 'block' }}>{cron.source === 'plugin' ? 'Managed by plugin' : 'Project schedule'}</UITypographyText>
          {cron.source === 'user'
            ? <CronToggle projectId={projectId} cron={cron} onSuccess={() => void refetch()} />
            : <UITypographyText className="typo-caption text-tertiary" title="Managed by the plugin that registered this schedule">Read only · owned by plugin</UITypographyText>}
        </div>
      ),
    },
  ];

  return (
    <UIPage width="full">
      <UIPageHeader title="Workflow Crons" description="Schedules registered for the selected project"
        actions={<UIButton aria-label="Refresh schedules" icon={<UIIcon name="ReloadOutlined" spin={isLoading} />} onClick={() => void refetch()} />}
        breadcrumbs={[{ title: 'Home', href: '/' }, { title: 'Workflows', href: '/p/workflows/runs' }, { title: 'Crons' }]} />
      <UITable dataSource={crons} columns={columns} loading={isLoading} rowKey="id" pagination={false} />
    </UIPage>
  );
}

function CronToggle({ projectId, cron, onSuccess }: { projectId: string; cron: CronInfo; onSuccess: () => void }) {
  const action = cron.enabled ? 'disable' : 'enable';
  const mutation = useMutateData<void, void>(projectWorkflowEndpoint(projectId, `crons/${encodeURIComponent(cron.id)}/${action}`));
  return <UIButton size="small" loading={mutation.isLoading} onClick={() => {
    mutation.mutateAsync().then(onSuccess).catch(() => {});
  }}>{cron.enabled ? 'Disable' : 'Enable'}</UIButton>;
}
