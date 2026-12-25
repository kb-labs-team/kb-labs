/**
 * @module @kb-labs/studio-app/modules/workflows/pages/workflows-crons-page
 * Project schedules.
 */

import * as React from 'react';
import { Link } from 'react-router-dom';
import { useMutateData, useData, useFormatters, useLocale } from '@kb-labs/studio-hooks';
import { UITable, UITypographyText, UIButton, UIIcon, UIPage, UIPageHeader } from '@kb-labs/studio-ui-kit';
import { projectWorkflowEndpoint } from '@kb-labs/workflow-contracts/routes';
import { useProjectContext } from '@/providers/project-context-provider';
import { formatWorkflowDate } from '../components/shared/format-date';
import styles from './workflow-collections.module.css';

export interface CronInfo {
  id: string;
  source: 'user' | 'plugin';
  schedule: string;
  timezone?: string;
  target: { workflow: string } | { handler: string };
  enabled: boolean;
  lastRun?: { id: string; status: string; time: string };
  nextFireAt?: string;
}

export type TranslateFn = (key: string, params?: Record<string, string | number>, fallback?: string) => string;

const STATUS_BADGE_KEYS: Record<string, string> = {
  queued: 'workflow.status.badge.queued',
  running: 'workflow.status.badge.running',
  success: 'workflow.status.badge.success',
  failed: 'workflow.status.badge.failed',
  cancelled: 'workflow.status.badge.cancelled',
  skipped: 'workflow.status.badge.skipped',
  waiting_approval: 'workflow.status.badge.waiting_approval',
  waiting_child: 'workflow.status.badge.waiting_child',
  interrupted: 'workflow.status.badge.interrupted',
  dlq: 'workflow.status.badge.dlq',
};

function pluralEn(count: number, singular: string, plural: string): string {
  return count === 1 ? singular : plural;
}

export function describeSchedule(expression: string, t: TranslateFn): string {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return expression;
  const [minute, hour, day, month, weekday] = fields;
  if (!minute || !hour || !day || !month || !weekday) return expression;

  if (day === '*' && month === '*' && weekday === '*') {
    if (hour === '*' && minute === '*') {
      return t('workflow.crons.cadence.everyMinute', undefined, 'Every minute');
    }

    const minuteStepMatch = /^\*\/(\d+)$/.exec(minute);
    if (hour === '*' && minuteStepMatch) {
      const count = Number.parseInt(minuteStepMatch[1]!, 10);
      if (Number.isFinite(count) && count > 0) {
        if (count === 1) {
          return t('workflow.crons.cadence.everyMinute', undefined, 'Every minute');
        }
        return t(
          'workflow.crons.cadence.everyNMinutes',
          { count },
          `Every ${count} ${pluralEn(count, 'minute', 'minutes')}`,
        );
      }
    }

    const hourStepMatch = /^\*\/(\d+)$/.exec(hour);
    if (hourStepMatch && /^\d+$/.test(minute)) {
      const count = Number.parseInt(hourStepMatch[1]!, 10);
      const minNum = Number.parseInt(minute, 10);
      if (Number.isFinite(count) && count > 0) {
        if (minNum === 0) {
          return t(
            'workflow.crons.cadence.everyNHours',
            { count },
            count === 1 ? 'Every hour' : `Every ${count} hours`,
          );
        }
        const paddedMin = String(minNum).padStart(2, '0');
        return t(
          'workflow.crons.cadence.everyNHoursAtMinute',
          { count, minute: paddedMin },
          count === 1 ? `Every hour at :${paddedMin}` : `Every ${count} hours at :${paddedMin}`,
        );
      }
    }

    if (hour === '*' && /^\d+$/.test(minute)) {
      const minNum = Number.parseInt(minute, 10);
      if (minNum === 0) {
        return t('workflow.crons.cadence.everyHour', undefined, 'Every hour');
      }
      return t('workflow.crons.cadence.everyHourAtMinute', { minute }, `Every hour at minute ${minute}`);
    }
  }

  if (day === '*' && month === '*') {
    if (/^\d+$/.test(hour) && /^\d+$/.test(minute)) {
      const time = `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`;
      if (weekday === '*') return t('workflow.crons.cadence.everyDayAt', { time }, `Every day at ${time}`);
      if (weekday === '1-5') return t('workflow.crons.cadence.weekdaysAt', { time }, `Weekdays at ${time}`);
      const days: Record<string, { key: string; fallback: string }> = {
        '0': { key: 'workflow.crons.cadence.days.sunday', fallback: 'Sundays' },
        '7': { key: 'workflow.crons.cadence.days.sunday', fallback: 'Sundays' },
        '1': { key: 'workflow.crons.cadence.days.monday', fallback: 'Mondays' },
        '2': { key: 'workflow.crons.cadence.days.tuesday', fallback: 'Tuesdays' },
        '3': { key: 'workflow.crons.cadence.days.wednesday', fallback: 'Wednesdays' },
        '4': { key: 'workflow.crons.cadence.days.thursday', fallback: 'Thursdays' },
        '5': { key: 'workflow.crons.cadence.days.friday', fallback: 'Fridays' },
        '6': { key: 'workflow.crons.cadence.days.saturday', fallback: 'Saturdays' },
      };
      const matchedDay = days[weekday];
      if (matchedDay) {
        const dayLabel = t(matchedDay.key, undefined, matchedDay.fallback);
        return t('workflow.crons.cadence.dayAt', { day: dayLabel, time }, `${matchedDay.fallback} at ${time}`);
      }
    }
  }

  return expression;
}

function formatDateValue(
  formatDate: ReturnType<typeof useFormatters>['formatDate'],
  date: string | undefined,
  timezone: string,
  noRunYetLabel: string,
) {
  if (!date) return noRunYetLabel;
  const formatted = formatWorkflowDate(formatDate, date, timezone);
  return formatted === '—' ? date : formatted;
}

function renderLastRun(
  cron: CronInfo,
  t: TranslateFn,
  formatDate: ReturnType<typeof useFormatters>['formatDate'],
  noRunYetLabel: string,
) {
  if (!cron.lastRun) {
    return (
      <UITypographyText className="typo-caption text-secondary" style={{ display: 'block', fontVariantNumeric: 'tabular-nums' }}>
        {t('workflow.crons.lastLabel', { value: noRunYetLabel }, `Last: ${noRunYetLabel}`)}
      </UITypographyText>
    );
  }
  const statusKey = STATUS_BADGE_KEYS[cron.lastRun.status.toLowerCase()];
  const statusLabel = statusKey
    ? t(statusKey, undefined, cron.lastRun.status.toUpperCase())
    : cron.lastRun.status.toUpperCase();
  const value = `${statusLabel} · ${formatDateValue(formatDate, cron.lastRun.time, cron.timezone || 'UTC', noRunYetLabel)}`;
  const isFailed = cron.lastRun.status === 'failed' || cron.lastRun.status === 'dlq';
  return (
    <UITypographyText className="typo-caption text-secondary" style={{ display: 'block', fontVariantNumeric: 'tabular-nums' }}>
      <Link
        to={`/p/workflows/runs/${encodeURIComponent(cron.lastRun.id)}`}
        style={{
          color: isFailed ? 'var(--error-text, var(--error))' : 'var(--color-link, inherit)',
          textDecoration: 'none',
        }}
        onClick={(event) => event.stopPropagation()}
      >
        {t('workflow.crons.lastLabel', { value }, `Last: ${value}`)}
      </Link>
    </UITypographyText>
  );
}

export default function WorkflowsCrons() {
  const { t } = useLocale();
  const { formatDate } = useFormatters();
  const { projectId: selectedProjectId } = useProjectContext();
  const projectId = selectedProjectId ?? '';
  const hasProjects = Boolean(selectedProjectId);
  const { data: cronsData, isLoading, refetch } = useData<{ crons: CronInfo[] }>(projectWorkflowEndpoint(projectId, 'crons'), { enabled: hasProjects });
  const crons = cronsData?.crons ?? [];
  const noRunYetLabel = t('workflow.crons.noRunYet', undefined, 'No run yet');
  const formatNext = (cron: CronInfo) => cron.nextFireAt
    ? formatDateValue(formatDate, cron.nextFireAt, cron.timezone || 'UTC', noRunYetLabel)
    : cron.enabled
      ? t('workflow.crons.notAvailable', undefined, 'Not available')
      : t('workflow.crons.notScheduled', undefined, 'Not scheduled');
  const columns = [
    {
      title: t('workflow.crons.columns.schedule', undefined, 'Schedule'), dataIndex: 'id', key: 'id', width: '28%',
      render: (id: string, cron: CronInfo) => (
        <div>
          <UITypographyText className="typo-body" strong style={{ display: 'block' }}>{id}</UITypographyText>
          <UITypographyText className="typo-caption text-secondary" style={{ display: 'block' }}>
            {'workflow' in cron.target
              ? t('workflow.crons.targetWorkflow', { name: cron.target.workflow }, `Workflow · ${cron.target.workflow}`)
              : t('workflow.crons.targetJob', { name: cron.target.handler }, `Job · ${cron.target.handler}`)}
          </UITypographyText>
        </div>
      ),
    },
    {
      title: t('workflow.crons.columns.cadence', undefined, 'Cadence'), dataIndex: 'schedule', key: 'schedule', width: '23%',
      render: (schedule: string, cron: CronInfo) => (
        <div>
          <UITypographyText className="typo-body" style={{ display: 'block' }}>{describeSchedule(schedule, t)}</UITypographyText>
          <div className={styles.cellInlineMeta}>
            <UITypographyText className="typo-caption text-tertiary" code>{schedule}</UITypographyText>
            <UITypographyText className="typo-caption text-tertiary">{cron.timezone || 'UTC'}</UITypographyText>
          </div>
        </div>
      ),
    },
    {
      title: t('workflow.crons.columns.execution', undefined, 'Execution'), dataIndex: 'enabled', key: 'enabled', width: '26%',
      render: (enabled: boolean, cron: CronInfo) => {
        const nextValue = formatNext(cron);
        return (
          <div>
            <UITypographyText className="typo-caption" strong style={{ display: 'block', color: enabled ? 'var(--success-text, var(--text-primary))' : 'var(--text-tertiary)' }}>
              {enabled ? t('workflow.status.enabled', undefined, 'Enabled') : t('workflow.status.disabled', undefined, 'Disabled')}
            </UITypographyText>
            {renderLastRun(cron, t, formatDate, noRunYetLabel)}
            <UITypographyText className="typo-caption text-tertiary" style={{ display: 'block', fontVariantNumeric: 'tabular-nums' }}>
              {t('workflow.crons.nextLabel', { value: nextValue }, `Next: ${nextValue}`)}
            </UITypographyText>
          </div>
        );
      },
    },
    {
      title: t('workflow.crons.columns.owner', undefined, 'Owner'), key: 'owner', width: '10%',
      render: (_: unknown, cron: CronInfo) => (
        <UITypographyText className="typo-caption text-secondary">
          {cron.source === 'plugin' ? t('workflow.source.plugin', undefined, 'Plugin') : t('workflow.source.project', undefined, 'Project')}
        </UITypographyText>
      ),
    },
    {
      title: t('workflow.crons.columns.actions', undefined, 'Actions'), key: 'action', width: '13%',
      render: (_: unknown, cron: CronInfo) => (
        cron.source === 'user'
          ? <CronToggle projectId={projectId} cron={cron} onSuccess={() => void refetch()} />
          : <UITypographyText className="typo-caption text-tertiary" title={t('workflow.crons.readOnlyTitle', undefined, 'Managed by the plugin that registered this schedule')}>{t('workflow.crons.readOnly', undefined, 'Read only')}</UITypographyText>
      ),
    },
  ];

  return (
    <UIPage>
      <UIPageHeader
        title={t('workflow.crons.title', undefined, 'Workflow Crons')}
        description={t('workflow.crons.description', undefined, 'Schedules registered for the selected project')}
        actions={<UIButton aria-label={t('workflow.actions.refreshSchedules', undefined, 'Refresh schedules')} icon={<UIIcon name="ReloadOutlined" spin={isLoading} />} onClick={() => void refetch()} />}
      />
      <UITable
        dataSource={crons}
        columns={columns}
        loading={isLoading}
        rowKey="id"
        pagination={false}
        mobileCardRender={(cron: CronInfo) => {
          const nextValue = formatNext(cron);
          return (
            <div className={styles.mobileCard}>
              <div className={styles.mobileCardHeader}>
                <span className={styles.mobileCardTitle}>{cron.id}</span>
                <UITypographyText className="typo-caption" strong style={{ color: cron.enabled ? 'var(--success-text, var(--text-primary))' : 'var(--text-tertiary)' }}>
                  {cron.enabled ? t('workflow.status.enabled', undefined, 'Enabled') : t('workflow.status.disabled', undefined, 'Disabled')}
                </UITypographyText>
              </div>
              <div className={styles.mobileCardDesc}>
                {'workflow' in cron.target
                  ? t('workflow.crons.targetWorkflow', { name: cron.target.workflow }, `Workflow · ${cron.target.workflow}`)
                  : t('workflow.crons.targetJob', { name: cron.target.handler }, `Job · ${cron.target.handler}`)}
              </div>
              <div className={styles.mobileCardMeta}>
                <span>{describeSchedule(cron.schedule, t)}</span>
                <span className={styles.mobileCardCode}>{cron.schedule}</span>
                <span>· {cron.timezone || 'UTC'}</span>
              </div>
              <div className={styles.mobileCardMeta}>
                {renderLastRun(cron, t, formatDate, noRunYetLabel)}
              </div>
              <div className={styles.mobileCardMeta}>
                <span>{t('workflow.crons.nextLabel', { value: nextValue }, `Next: ${nextValue}`)}</span>
              </div>
              <div className={styles.mobileCardFooter}>
                <span className={styles.mobileCardMeta}>{cron.source === 'plugin' ? t('workflow.source.plugin', undefined, 'Plugin') : t('workflow.source.project', undefined, 'Project')}</span>
                {cron.source === 'user' ? (
                  <CronToggle projectId={projectId} cron={cron} onSuccess={() => void refetch()} />
                ) : (
                  <UITypographyText className="typo-caption text-tertiary">{t('workflow.crons.readOnly', undefined, 'Read only')}</UITypographyText>
                )}
              </div>
            </div>
          );
        }}
      />
    </UIPage>
  );
}

function CronToggle({ projectId, cron, onSuccess }: { projectId: string; cron: CronInfo; onSuccess: () => void }) {
  const { t } = useLocale();
  const action = cron.enabled ? 'disable' : 'enable';
  const mutation = useMutateData<void, void>(projectWorkflowEndpoint(projectId, `crons/${encodeURIComponent(cron.id)}/${action}`));
  return <UIButton size="small" loading={mutation.isLoading} onClick={() => {
    mutation.mutateAsync().then(onSuccess).catch(() => {});
  }}>{cron.enabled ? t('workflow.actions.disable', undefined, 'Disable') : t('workflow.actions.enable', undefined, 'Enable')}</UIButton>;
}
