/**
 * @module @kb-labs/studio-app/modules/workflows/pages/workflows-crons-page
 * Project schedules.
 */

import * as React from 'react';
import { useMutateData, useData } from '@kb-labs/studio-hooks';
import { formatCompactDateTime, UITable, UITypographyText, UIButton, UIIcon, UIPage, UIPageHeader } from '@kb-labs/studio-ui-kit';
import { projectWorkflowEndpoint } from '@kb-labs/workflow-contracts/routes';
import { useProjectContext } from '@/providers/project-context-provider';
import styles from './workflow-collections.module.css';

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
  const formatted = formatCompactDateTime(date, timezone);
  return formatted === '—' ? date : formatted;
}

export default function WorkflowsCrons() {
  const { projectId: selectedProjectId } = useProjectContext();
  const projectId = selectedProjectId ?? '';
  const hasProjects = Boolean(selectedProjectId);
  const { data: cronsData, isLoading, refetch } = useData<{ crons: CronInfo[] }>(projectWorkflowEndpoint(projectId, 'crons'), { enabled: hasProjects });
  const crons = cronsData?.crons ?? [];
  const columns = [
    {
      title: 'Schedule', dataIndex: 'id', key: 'id', width: '32%',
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
      title: 'Cadence', dataIndex: 'schedule', key: 'schedule', width: '24%',
      render: (schedule: string, cron: CronInfo) => (
        <div>
          <UITypographyText className="typo-body" style={{ display: 'block' }}>{describeSchedule(schedule)}</UITypographyText>
          <div className={styles.cellInlineMeta}>
            <UITypographyText className="typo-caption text-tertiary" code>{schedule}</UITypographyText>
            <UITypographyText className="typo-caption text-tertiary">{cron.timezone || 'UTC'}</UITypographyText>
          </div>
        </div>
      ),
    },
    {
      title: 'Execution', dataIndex: 'enabled', key: 'enabled', width: '27%',
      render: (enabled: boolean, cron: CronInfo) => (
        <div>
          <UITypographyText className="typo-caption" strong style={{ display: 'block', color: enabled ? 'var(--success-text, var(--text-primary))' : 'var(--text-tertiary)' }}>
            {enabled ? 'Enabled' : 'Disabled'}
          </UITypographyText>
          <UITypographyText className="typo-caption text-secondary" style={{ display: 'block', fontVariantNumeric: 'tabular-nums' }}>
            Last: {cron.lastRun ? `${cron.lastRun.status.toUpperCase()} · ${formatDate(cron.lastRun.time, cron.timezone || 'UTC')}` : 'No run yet'}
          </UITypographyText>
          <UITypographyText className="typo-caption text-tertiary" style={{ display: 'block', fontVariantNumeric: 'tabular-nums' }}>
            Next: {cron.nextFireAt ? formatDate(cron.nextFireAt, cron.timezone || 'UTC') : enabled ? 'Not available' : 'Not scheduled'}
          </UITypographyText>
        </div>
      ),
    },
    {
      title: 'Owner', key: 'action', width: '17%',
      render: (_: unknown, cron: CronInfo) => (
        <div>
          <UITypographyText className="typo-caption text-secondary" style={{ display: 'block' }}>{cron.source === 'plugin' ? 'Plugin' : 'Project'}</UITypographyText>
          {cron.source === 'user'
            ? <CronToggle projectId={projectId} cron={cron} onSuccess={() => void refetch()} />
            : <UITypographyText className="typo-caption text-tertiary" title="Managed by the plugin that registered this schedule">Read only</UITypographyText>}
        </div>
      ),
    },
  ];

  return (
    <UIPage>
      <UIPageHeader title="Workflow Crons" description="Schedules registered for the selected project"
        actions={<UIButton aria-label="Refresh schedules" icon={<UIIcon name="ReloadOutlined" spin={isLoading} />} onClick={() => void refetch()} />}
        breadcrumbs={[{ title: 'Home', href: '/' }, { title: 'Workflows', href: '/p/workflows/runs' }, { title: 'Crons' }]} />
      <UITable
        dataSource={crons}
        columns={columns}
        loading={isLoading}
        rowKey="id"
        pagination={false}
        mobileCardRender={(cron: CronInfo) => (
          <div className={styles.mobileCard}>
            <div className={styles.mobileCardHeader}>
              <span className={styles.mobileCardTitle}>{cron.id}</span>
              <UITypographyText className="typo-caption" strong style={{ color: cron.enabled ? 'var(--success-text, var(--text-primary))' : 'var(--text-tertiary)' }}>
                {cron.enabled ? 'Enabled' : 'Disabled'}
              </UITypographyText>
            </div>
            <div className={styles.mobileCardDesc}>
              {'workflow' in cron.target ? `Workflow · ${cron.target.workflow}` : `Job · ${cron.target.handler}`}
            </div>
            <div className={styles.mobileCardMeta}>
              <span>{describeSchedule(cron.schedule)}</span>
              <span className={styles.mobileCardCode}>{cron.schedule}</span>
              <span>· {cron.timezone || 'UTC'}</span>
            </div>
            <div className={styles.mobileCardMeta}>
              <span>Last: {cron.lastRun ? `${cron.lastRun.status.toUpperCase()} · ${formatDate(cron.lastRun.time, cron.timezone || 'UTC')}` : 'No run yet'}</span>
            </div>
            <div className={styles.mobileCardMeta}>
              <span>Next: {cron.nextFireAt ? formatDate(cron.nextFireAt, cron.timezone || 'UTC') : cron.enabled ? 'Not available' : 'Not scheduled'}</span>
            </div>
            <div className={styles.mobileCardFooter}>
              <span className={styles.mobileCardMeta}>{cron.source === 'plugin' ? 'Plugin' : 'Project'}</span>
              {cron.source === 'user' ? (
                <CronToggle projectId={projectId} cron={cron} onSuccess={() => void refetch()} />
              ) : (
                <UITypographyText className="typo-caption text-tertiary">Read only</UITypographyText>
              )}
            </div>
          </div>
        )}
      />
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
